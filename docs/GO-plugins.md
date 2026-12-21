# GO-plugins — 插件系统实现说明与验证记录

> 对应需求：**方案 C（清单式数据贡献点）+ 方案 A（沙箱化前端 iframe / Sidecar 后端插件）+ 插件管理界面 + SDK / 示例**。
> 面向插件作者的完整文档见 [`docs/PLUGIN-SDK.md`](./PLUGIN-SDK.md)。

## 1. 架构总览

```
plugin.json（清单）
   │  校验（manifest.go）：id/version/permissions/contributes/backend 白名单 + 拒绝未知字段
   ▼
Manager（internal/plugins/manager.go）
   ├── builtin registry  ← internal/plugins/builtin（internal/nginx init() 注册 nginx）
   ├── 磁盘插件目录 <DATA_DIR>/plugins/<id>/（zip 安全校验 zip.go → 临时目录 → 原子 rename）
   ├── 状态持久化 SQLite kv: plugins.state.json（启用/来源/时间/清单哈希；零 schema 改动）
   ├── Sidecar supervisor（sidecar.go）：空闲端口 + 随机 token + 健康检查 + 200 行环形日志 + 崩溃重启（0.5/1/2s，最多 3 次）
   └── 贡献点聚合 Contributions()：tools / themes / snippets / panels / terminalMenu（仅 enabled）
   ▼
internal/api/plugins.go
   ├── 管理 API：GET/POST /api/plugins...、assets、logs、health、samples、upgrade
   ├── 代理：ANY /api/plugins/{id}/api/{path...} → ReverseProxy(127.0.0.1:<port>/api/...) 或 builtin.NativeHandler
   └── 注入：X-Nebula-Plugin-Token / X-Nebula-Plugin-Id / X-Nebula-User-Id
   ▼
前端
   ├── components/panels/plugins/PluginsPanel.tsx（「插件」管理视图 nav-plugins）
   ├── components/plugins/PluginFrame.tsx（sandbox iframe + postMessage 桥）
   ├── components/plugins/PluginPanelHost.tsx + nativePanels.tsx（iframe / 内置 native 面板）
   ├── ConsoleShell 动态导航：nav-plugin-<panelId> / view-plugin-<panelId>（含 nginx）
   ├── TerminalAppearance 插件主题合并；TerminalSettingsPanel 主题网格显示 Neon Ocean
   └── Snippets 只读插件快捷命令（fromPlugin / readOnly）
```

## 2. 文件清单

### 后端（新增）

| 文件 | 说明 |
| --- | --- |
| `internal/plugins/builtin/builtin.go` | 内置插件注册表：`Register`、`RegisterNative`（支持 `http.Handler`、`func(w,r)` 或工厂 `func(Deps) http.Handler`）、`SetDeps/GetDeps`（HostCreds/Audit/DataDir/Version）、`All/Get/NativeHandler/NativeIDs` |
| `internal/plugins/manifest.go` | `Manifest` 结构、`ParseManifest/ValidateManifest`、权限白名单、工具/主题/面板/菜单/Sidecar 字段严格校验 |
| `internal/plugins/zip.go` | zip 安全检查（`..`/绝对路径/符号链接/特殊文件/体积/条目数/唯一 `plugin.json`/入口存在性）、`PeekManifestID`、`extractZip` |
| `internal/plugins/manager.go` | `Manager`（加载内置 + 磁盘插件、状态 KV、列表视图、启停/重启/卸载、资产路径解析、日志/健康） |
| `internal/plugins/manager_install.go` | 贡献点聚合 `Contributions()`、`InstallZip/InstallBase64/InstallURL/InstallSample`、升级、示例扫描、URL 下载（20s/20MB）、工具冲突检测 |
| `internal/plugins/sidecar.go` | Sidecar 监督器（进程组、健康探测带 token、日志、重启退避、停止/重启、ProbeHealth） |
| `internal/plugins/logs.go` | 200 行环形日志缓冲与行拆分 writer |
| `internal/plugins/proc_unix.go` / `proc_windows.go` | 进程组创建与进程树终止 |
| `internal/plugins/tools_map.go` | 管理器工具贡献的 wire 结构（避免 installer → plugins 循环依赖） |
| `internal/plugins/plugins_test.go` | 单测（清单/zip/生命周期/升级/内置/工具冲突/sidecar 崩溃与坏 sidecar/示例与 URL 安装） |
| `internal/api/plugins.go` | 插件路由与处理器（安装/升级/启停/重启/卸载/日志/健康/资产/代理/贡献点/示例/审计） |
| `internal/api/plugins_snippets.go` | 插件快捷命令的只读视图与写保护 |

### 后端（最小改动）

| 文件 | 改动 |
| --- | --- |
| `internal/api/server.go` | `Server.plugins` 字段；`New` 中 `initPlugins`（创建 Manager、`builtin.SetDeps`、注册 installer 工具 provider）与 `StartAllAsync`；`routes()` 中 `registerPluginRoutes(m)`；保留 M/V 的 tmux 与 install/versions 路由 |
| `internal/api/stub_misc.go` | `Shutdown()` 增加 `s.plugins.StopAll()` |
| `internal/api/handlers_core.go` | `GET /api/snippets` 合并插件快捷命令；`GET/PUT/PATCH/DELETE /api/snippets/{id}` 支持只读插件命令 |
| `internal/installer/plugin_tools.go`（新） | `ExternalTool`、`RegisterExternalToolsProvider`、`RegisterExternalToolSource`、`AllExternalTools`、`GetExternalTool`、`ExternalToolPluginID`、`AllTools`、`ResetExternalToolsProvider`、`ValidateExternalTool` |
| `internal/installer/catalog.go` | `GetTool` 回退外部工具；`PublicTools/Categories/AllToolIDs` 改用 `AllTools()`；`ToPublicTool` 增加 `pluginId` |
| `internal/api/install.go` | 未知工具错误提示补充「若为已禁用插件贡献的工具，请先在插件管理中启用」 |

### 前端（新增）

| 文件 | 说明 |
| --- | --- |
| `components/panels/plugins/PluginsPanel.tsx` | 插件管理面板：header、统计条、筛选/搜索、卡片网格、启停开关、重启/健康/日志/打开面板/卸载、安装对话框（示例/上传 ZIP/URL）、日志对话框、卸载确认；`data-testid` 与规格一致 |
| `components/plugins/PluginFrame.tsx` | iframe 宿主（预检 + sandbox + 加载态 + 错误态 + postMessage 桥 init/theme/resize/notify/copy/navigate/ready + ref.reload） |
| `components/plugins/PluginPanelHost.tsx` | 按 panel.type 渲染 iframe 或 native 组件；iframe 工具栏（标题/重新加载） |
| `components/plugins/nativePanels.tsx` | native 面板映射 `NginxPanel → @/components/panels/nginx/NginxPanel`（React.lazy + 缺失容错） |
| `components/plugins/types.ts` | 插件前端类型、状态/权限/分类标签、`PLUGINS_CHANGED_EVENT`、`emitPluginsChanged` |

### 前端（最小改动）

| 文件 | 改动 |
| --- | --- |
| `components/context/TerminalContextMenu.tsx` | 终端右键菜单追加「插件命令」分组（`terminalMenu` 贡献，最多 8 项，`ctx-plugin-menu-<pluginId>-<id>`），未连接终端时禁用 |
| `components/layout/ConsoleShell.tsx` | `ViewKey` 增加 `"plugins"` 与 `` `plugin-panel:${string}` ``；`VIEWS` 新增「插件」(`nav-plugins`)；拉取 `/api/plugins/contributions` 动态追加 `nav-plugin-<panelId>`；渲染 `view-plugins`（`PluginsPanel`）与 `view-plugin-<panelId>`（`PluginPanelHost`）；监听 `nebula:plugins-changed` 与 `nebula:navigate` 的 `plugin-panel:` 形式；当前插件面板被禁用/卸载时自动回到插件管理 |
| `components/terminal/TerminalAppearance.ts` | 插件主题注册表：`setPluginTerminalThemes`、`getPluginTerminalThemes`、`getAllThemePresets`、`usePluginThemePresets`、`ensurePluginThemesLoaded`；`normalizeAppearance` 接受插件主题 id；启动加载时先拉取插件主题；当前插件主题被移除时回退 `nebula` |
| `components/settings/TerminalSettingsPanel.tsx` | 主题网格渲染内置 + 插件主题，并显示插件主题数量提示（`plugin-themes-hint`） |
| `components/panels/snippets/Snippets.tsx` | 识别 `fromPlugin/readOnly`：显示「插件 · 名称」徽标与「只读」标记、隐藏编辑/删除按钮、增加来源筛选（全部来源/内置/插件） |
| `lib/snippet-types.ts` | `SnippetView` 增加 `fromPlugin?`、`pluginName?`、`readOnly?` |

### 示例 / 脚本 / 文档

| 文件 | 说明 |
| --- | --- |
| `examples/plugins/theme-neon/**` + `dist/theme-neon.zip` | 数据型示例：主题 `neon-ocean`、2 条快捷命令、1 条终端菜单 |
| `examples/plugins/hello-panel/**` + `dist/hello-panel.zip` | iframe 示例：`ui/index.html`（postMessage 桥演示、深色玻璃风格）+ 工具 `tree`（apt）+ 快捷命令 + 终端菜单 |
| `examples/plugins/sysinfo-sidecar/**` + `dist/sysinfo-sidecar.zip` | Sidecar + iframe 示例：零依赖 Node.js `server.js`（token 校验、`/health`、`/api/ping`、`/api/info`、`/api/echo`、`/api/crash`）+ `ui/index.html` |
| `scripts/build-sample-plugins.mjs` | 纯 Node.js 可复现 zip 打包/校验（`--check`） |
| `scripts/verify-plugins.mjs` | 插件 API 端到端验证（22 项） |
| `scripts/verify-plugins-ui.mjs` | Playwright UI 验证（18 项 + 14 张截图） |
| `docs/PLUGIN-SDK.md` | 插件 SDK 文档 |
| `docs/GO-plugins.md` | 本文档 |
| `docs/screenshots/plugins/*.png` + `report.json` | UI 验收截图与报告 |

## 3. API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/plugins` | `{ plugins: PluginView[] }`（内置优先，其次按名称） |
| GET | `/api/plugins/contributions` | 已启用插件的 `{ tools, themes, snippets, panels, terminalMenu }` |
| GET | `/api/plugins/samples` | 示例插件列表 |
| POST | `/api/plugins/install` | multipart `file` / JSON `zipBase64` / `url` / `sample`；`?enable=0|1`；201 `{ plugin }`（sidecar 启动失败时附 `warning`） |
| POST | `/api/plugins/{id}/upgrade` | 升级（200 `{ plugin }`；id 不一致 400） |
| GET | `/api/plugins/{id}` | `{ plugin }` |
| POST | `/api/plugins/{id}/enable` / `disable` / `restart` | 生命周期操作 → `{ plugin, warning? }` |
| DELETE | `/api/plugins/{id}` | 卸载（内置 400）→ `{ ok: true, id }` |
| GET | `/api/plugins/{id}/logs?lines=200` | `{ lines: [{ts, stream, line}], running }` |
| GET | `/api/plugins/{id}/health` | `{ ok, pluginId, status, port?, statusCode?, error? }` |
| GET/HEAD | `/api/plugins/{id}/assets/{path...}` | 静态资源（仅 enabled；其它方法 405；`..`/`%2e` 400/404） |
| ANY | `/api/plugins/{id}/api/{path...}` | Sidecar 代理（→ 127.0.0.1:`<port>`/api/...，注入 token/id/user 头）或内置 native handler（去掉 `/api/plugins/<id>` 前缀） |

代理路径约定：`/api/plugins/<id>/api/<rest>` → sidecar `/<api>/<rest>`；例如 `/api/plugins/sysinfo-sidecar/api/info` → sidecar `/api/info`，`/api/plugins/sysinfo-sidecar/api` → sidecar `/api`；查询串原样保留。内置 native handler 收到的是去掉 `/api/plugins/<id>` 后的路径（nginx：`/api/plugins/nginx/api/status` → `/status`；`/api/plugins/nginx/api` → `/api`，nginx handler 的 `/` 路由兜底返回索引 JSON）。

审计事件（`type: "plugin"`）：安装插件 / 升级插件 / 启用插件 / 禁用插件 / 重启插件 / 卸载插件，meta 含 `pluginId/version/action/source/enabled/status`。

## 4. 关键设计决策

1. **持久化用 `kv` 表**：不新增 SQLite 表、不改 `store_test.go` 的表清单测试；状态键 `plugins.state.json` 保存 `{enabled, source, installedAt, updatedAt, manifestHash}`。
2. **安装原子性**：zip 先在 `<DATA_DIR>/plugins/.tmp-<id>-<ts>` 解压，再 rename 到 `plugins/<id>`；升级时旧目录先 rename 为 `.old-*`，失败回滚并恢复旧 sidecar。
3. **工具合并无循环依赖**：`internal/installer` 定义 `ExternalTool` 与 provider 注册函数，`api.New` 把 `plugins.Manager.InstallerTools()` 适配注入；`GetTool` 每次实时读取（启停插件即时生效），内置工具优先、跨插件工具 id 冲突在安装时 409 拒绝（含内置工具 id 冲突）。
4. **Sidecar 健康检查带 token**：宿主探测 `healthPath` 时同样携带 `X-Nebula-Plugin-Token`，因此示例 sidecar 可以对所有请求（含 `/health`）强制校验 token，直连无 token 一律 401。
5. **进程树清理**：Unix 下 `Setpgid`，停止时向 `-pid` 进程组发送 SIGTERM，超时 SIGKILL；启动超时同样强制终止。
6. **不阻塞启动**：`api.New` 中已启用 sidecar 的启动通过 `StartAllAsync` 在 goroutine 中进行（状态 `starting`），`Shutdown()` 并发停止全部 sidecar。
7. **内置插件不可卸载**：`Uninstall` 对内建返回 400；磁盘上若存在与内置同 id 的目录会被忽略；zip 安装同 id 返回 409。内置插件前端通过 `nativePanels.tsx` 懒加载映射，`React.lazy` + `.catch` 容错避免模块缺失导致整站构建失败。
8. **插件主题动态扩展**：`TerminalAppearance` 在启动加载外观前先拉取 `/api/plugins/contributions`，保证服务器保存的插件主题 id 能通过 `normalizeAppearance`；`nebula:plugins-changed` 事件触发重新加载与回退。
9. **与并行 worker 的集成**：V（软件中心版本选择，提交 `0b41135`）与 M（右键菜单 + tmux，提交 `9390a21`）提交后在其基础上做最小接入；NG（内置 nginx 插件，提交 `d5c2949`）直接使用 `builtin.Register/RegisterNative/SetDeps` 接口，零改动接入。

## 5. 验证结果

构建与静态检查（本地实际执行）：

| 命令 | 结果 |
| --- | --- |
| `go build ./...` | PASS |
| `go vet ./...` | PASS |
| `go test ./internal/...` | PASS（api / crypto / installer / nginx / plugins / store 全部 ok） |
| `npx tsc --noEmit` | PASS |
| `npm run build:web` | PASS（vite build + sync-webui 45 文件） |
| `node scripts/build-sample-plugins.mjs --check` | PASS（3 个示例 zip 与源目录一致） |

`go test ./internal/plugins/` 单测覆盖：

- `TestManifestValidation`：合法清单 + 21 组非法用例（缺失名称/非法 id/重复权限/未知权限/非法颜色/第三方 native/iframe 入口越界/工具 method/包名与 versionCmd 注入/主题缺键/非法键/sidecar 绝对路径/环境变量 NEBULA_ 前缀/healthPath/native 后端/未知 mode 等），以及未知字段拒绝；
- `TestZipSafety`：合法 zip、单一顶层目录（忽略 `__MACOSX`）、`../` 与嵌套穿越、绝对路径、无/多个 `plugin.json`、入口缺失、sidecar 相对可执行文件缺失/存在、非 zip、>20MB、符号链接、声明解压 >100MB；
- `TestInstallLifecycle`：安装 → 目录写入 → 重复 409 → 与内置工具冲突 409 → 贡献点（panels/tools/snippets/themes/terminalMenu）→ 资产解析与穿越拒绝 → 禁用/启用 → 重启持久化 → 卸载清理与不再列出；
- `TestUpgrade`：1.0.0 → 1.1.0 文件替换；
- `TestBuiltinNotRemovable`：builtin 视图、卸载 400、与 builtin id 冲突 409、禁用/启用及贡献点消失/恢复；
- `TestToolConflictBetweenPlugins`：跨插件工具 id 冲突 409（含占用插件已禁用时）；
- `TestSidecarLifecycle`（真实 node 进程）：安装示例 sysinfo-sidecar → running + port → 无 token 直连 401 → 带 token `/api/info` 正常 → 日志 → 健康 → 重启 → 禁用 stopped → 重启被拒 → 启用恢复 → 卸载清理；
- `TestSidecarCrashRestartAndBadSidecar`：启动即退出（error + 中文 lastError + stderr 日志 + 服务不崩溃 + 卸载清理）、启动超时（error 含「超时」+ 进程被终止）、运行中 `/api/crash` 后自动重启并分配新端口；
- `TestSamplesAndURLInstall`：3 个示例类型（data/iframe/sidecar）、sample 安装、URL 安装（本地 HTTP 服务）、404 URL 中文 400、file:// 拒绝。

`node scripts/verify-plugins.mjs`（端口 3186，临时 DATA_DIR，实际执行）— **22/22 PASS**：

1. 初始列表含内置 nginx（builtin/removable/工具/native 面板）✔
2. `/api/plugins/contributions` 200 且结构完整（含 nginx）✔
3. 内置插件不可卸载（400）；可禁用（native API 409）→ 启用（200）✔
4. `/api/plugins/samples` 列出 3 个示例及类型 ✔
5. multipart 上传 theme-neon.zip → 启用 → contributions 含主题 `neon-ocean`、2 条快捷命令、terminalMenu ✔
6. `/api/snippets` 合并只读插件快捷命令（`fromPlugin`/`readOnly`），PUT/DELETE 被拒 ✔
7. 重复安装同 id → 409 中文 ✔
8. 上传 hello-panel.zip → assets `ui/index.html` 200 html、根路径返回 entry、POST 405 ✔
9. `/api/install/tools` 含 `tree`（pluginId=hello-panel）与 `nginx`（pluginId=nginx）；分类计数同步；`/api/install/check` 检测 tree；`run` 未知工具 400 白名单，tree/nginx 通过白名单（无效主机 404）✔
10. 安装 sysinfo-sidecar → running + 端口；代理 `/api/info` 返回 hostname/pid/pluginId；`/api` 根路径；`/api/echo?msg=...` 保留查询串并注入 `X-Nebula-Plugin-Id`/`X-Nebula-User-Id`；无 token 直连 401 ✔
11. sidecar assets 200 html；health 200；logs 含启动行与请求记录 ✔
12. `POST /api/crash` → 自动重启恢复 running 且端口变化 ✔
13. 禁用 → stopped、代理 409 中文、assets 409、贡献点消失、旧端口关闭；启用恢复 running + `/api/ping` ✔
14. 重启 → PID 变化、running ✔
15. 卸载 → 404、目录删除、端口关闭、代理 404 ✔
16. 资产路径穿越 5 种变体（`../`、`%2e%2e`、嵌套、`..%2f`、`..%5c`）全部 400/404 且不泄露；不存在插件 404 ✔
17. 坏 zip（无 manifest / 非法 id / 非法权限 / 越界路径 zip / 非 zip / 非法 base64）全部 400 中文且未写入越界文件 ✔
18. 坏 sidecar（启动即退出、启动超时）→ 201 安装 + status=error + 中文 lastError + stderr/stdout 日志 + 服务不崩溃 + 卸载清理 ✔
19. URL 安装（本地临时 HTTP 服务）→ 201；404 URL → 400 中文；file:// → 400 ✔
20. sample 安装（enable=false）→ upgrade 接口 1.0.0→1.1.0 → 启用 ✔
21. 卸载 hello-panel → tree 工具移除（nginx 保留）；审计含安装/升级/启用/禁用/卸载 plugin 事件；插件目录无残留 ✔
22. 重启服务（复用 DATA_DIR）→ theme-neon 仍启用且为 1.1.0；内置 nginx 正常；贡献点保留 ✔

`node scripts/verify-plugins-ui.mjs`（端口 3326，临时 DATA_DIR，Chromium headless）— **18/18 PASS，14 张截图，console error 0 / pageerror 0 / 失败请求 0**：

| 截图 | 内容 |
| --- | --- |
| `01-plugins-empty-or-builtin.png` | 插件管理视图 + 内置 nginx 卡片 |
| `02-install-dialog.png` | 安装对话框（示例插件 tab） |
| `03-installed-data-plugin.png` | 上传 theme-neon.zip 后已安装卡片（主题/快捷命令/菜单贡献） |
| `04-iframe-panel.png` | hello-panel 动态导航 `nav-plugin-hello` → iframe 渲染并完成 `nebula:init`（含 Toast 演示） |
| `05-sidecar-running.png` | sysinfo-sidecar 运行中（端口/贡献摘要） |
| `06-sidecar-panel.png` | sysinfo 面板经宿主代理读取 sidecar（hostname/pid/内存） |
| `07-sidecar-logs.png` | 日志对话框（stdout/stderr） |
| `08-disabled.png` | 禁用后状态、导航面板消失 |
| `09-uninstall-confirm.png` | 卸载确认对话框 |
| `10-after-uninstall.png` | 卸载后列表更新 |
| `11-builtin-plugin-nginx.png` | 内置 nginx 徽标、不可卸载、原生面板已渲染 |
| `12-plugin-theme.png` | 终端外观设置中的插件主题 Neon Ocean 选中生效 |
| `13-mobile-plugins.png` | 390×844 插件列表 |
| `14-mobile-install-dialog.png` | 390×844 安装对话框 |

其他覆盖：快捷命令面板只读插件命令（来源筛选 + 无编辑/删除按钮 + 只读标记）；插件主题选中后 `shell-root[data-terminal-theme=neon-ocean]`。

### 回归

- `go test ./internal/...` 全通过（含 V 的 installer 版本选择测试、M 的 tmux 测试、NG 的 nginx 测试）。
- `node scripts/verify-core.mjs --no-build`：**27/27 PASS**（首次运行发现数据目录多出空的 `plugins/` 目录，已改为按需惰性创建，重启后数据目录仅含 `nebula.db*`）。
- `node scripts/verify-settings-ui.mjs --skip-build`：**18/18 PASS**（10 张截图，无 console error / pageerror / 失败请求）。

## 6. 已知限制与遗留

- 插件与宿主同用户运行，非操作系统级沙箱；iframe 使用 `allow-scripts allow-same-origin`（与宿主同源）以便直接调用 `/api/plugins/<id>/api/*`，适合本地可信插件。
- 插件主题的滚动条颜色未在调色板中声明时使用默认半透明值。
- 终端右键菜单已追加「插件命令」分组（`components/context/TerminalContextMenu.tsx`，读取 `/api/plugins/contributions` 的 `terminalMenu`，最多显示 8 项，`ctx-plugin-menu-<pluginId>-<id>`）。
- Sidecar 日志仅保存在内存（最近 200 行），宿主重启后清空。
- 插件目录 `<DATA_DIR>/plugins/` 不随 SQLite 备份。
