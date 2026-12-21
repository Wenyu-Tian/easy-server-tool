# H2 — 插件面板元数据（描述/分类）+ 面板内 Tab 持久化

本文件记录 H2 的接口/校验规则、内置插件分类映射、面板 Tab 持久化 key 清单、测试与回归结果、截图以及共享文件改动点。

提交：
- `3cde3a4` feat(plugins): panel metadata description/category（schema、校验、内置面板、单测）
- `263eb52` feat(panels): persist top-level panel tabs via useUiPref；新增 `verify-hub-meta.mjs` / `verify-hub-tabs-ui.mjs`

## 1. 面板元数据字段（后端 + 前端类型）

### 1.1 新字段

| 结构体 / 类型 | 文件 | 新增字段 |
| --- | --- | --- |
| `builtin.Panel` | `internal/plugins/builtin/builtin.go` | `Description string \`json:"description,omitempty"\``、`Category string \`json:"category,omitempty"\`` |
| `manifest.PanelSpec` | `internal/plugins/manifest.go` | 同上 |
| `PluginPanelSpec` | `components/plugins/types.ts` | `description?: string; category?: string;` |

- `PanelContribution`（`internal/plugins/manager_install.go`）内嵌 `PanelSpec`，因此 `GET /api/plugins/contributions` 的 `panels[]` 自动带出 `description`、`category`、`icon`、`color`（来自所在插件 `man.Color`）、`order`、`title`、`type`、`entry`、`pluginId`、`pluginName`、`builtin`。
- 前端 `PanelContribution extends PluginPanelSpec` 同样自动带出，无需改动 `nativePanels.tsx` / 业务逻辑。
- `cloneDefinition`（`builtin.go`）按值拷贝 `Panel` 切片，string 字段天然被复制，无需特殊处理。
- 内置插件 `Definition` → `Manifest` 经 JSON 往返（`builtinToManifest`），再走 `ValidateManifest(&m, true)`，因此内置面板也经过同一套校验与缺省归一化。

### 1.2 校验规则（`ValidateManifest` 中面板循环）

`ParseManifest` 使用 `json.Decoder.DisallowUnknownFields()`，因 `PanelSpec` 已有对应 json tag，新字段被自动接受，未知字段仍被拒绝。

- `description`：先 `strings.TrimSpace`，按 **rune 数**（中文按字符计）校验 `≤ 120`；超长 → `400` 中文错误：`面板「<id>」的 description 不能超过 120 个字符`。
- `category`：先 `TrimSpace`；为空允许 → 归一化为 `extension`；给出时必须在白名单 `core | hosts | web | data | monitor | extension` 内，否则 → `400` 中文错误：`面板「<id>」的 category「<v>」不受支持（可用：core/hosts/web/data/monitor/extension）`。
- 新增常量/白名单：`PanelCategoryLabels`、`panelCategoryOrder`、`PanelDescriptionMaxRunes = 120`（`internal/plugins/manifest.go`）。
- 旧 manifest（面板无 `description`/`category`）完全兼容：`description=""`、`category="extension"`。
- 已有校验不变：`id` 正则/去重、`title` 必填、`icon` 缺省 `Puzzle`、`order` 缺省 `50`、`type` 仅 `iframe`（第三方）/`native`（内置）。

### 1.3 内置插件面板分类映射表

| 插件 id / 面板 id | 标题 | Category | Description | Icon | Color | Order |
| --- | --- | --- | --- | --- | --- | --- |
| `nginx` | Nginx | `hosts` | 站点 / 主配置 / 日志 / 上游负载均衡 | `Globe` | `#34d399` | 60 |
| `nginx-wizard` | 建站向导 | `web` | 静态 / PHP / Node / Java / Go 一键建站 | `Wand2` | `#a78bfa` | 62 |
| `nginx-ssl` | SSL 证书 | `web` | Let's Encrypt / 自签 / 上传 · 到期提醒 | `ShieldCheck` | `#22d3ee` | 63 |
| `nginx-stats` | 访问统计 | `web` | PV/UV · 状态码 · Top 路径 · 趋势图 | `BarChart3` | `#22d3ee` | 64 |
| `apps-manager` | 应用管理 | `web` | Node / Java / Go / Python 应用托管 | `Boxes` | `#38bdf8` | 65 |
| `cron-manager` | 计划任务 | `web` | systemd timer · Cron 表达式 · 立即执行 | `CalendarClock` | `#f59e0b` | 66 |
| `docker-manager` | Docker | `web` | 容器 / 镜像 / 网络 / 卷 可视化管理 | `Container` | `#2496ed` | 67 |
| `monitor-center` | 监控告警 | `monitor` | 指标趋势 · 阈值规则 · Webhook 通知 | `Activity` | `#f43f5e` | 68 |
| `database-manager` | 数据库 | `data` | PostgreSQL / MySQL · SQL 控制台 · 备份 | `Database` | `#22d3ee` | 70 |
| `wenyu-bots` | Bots | `extension` | 多 bot 会话 · 项目工作区 · 任务编排 · Needs you | `Bot` | `#22d3ee` | 72 |

分布：`hosts×1`（nginx）、`web×6`、`monitor×1`、`data×1`、`core×0`、`extension×1`（`wenyu-bots`；其余内置面板均有明确分类；外部插件缺省 `extension`）。

> 更新（wenyu-bots）：内置插件面板由 9 个增至 **10 个**。第 10 个 `wenyu-bots`（包 `internal/wenyubots`，标题「Bots」，`category: extension`，`order: 72`，`icon: Bot`，`color: #22d3ee`，`FullBleed: true`）由 `internal/plugins/panelmeta/panelmeta_test.go`（blank import 增至 10 个）与 `scripts/verify-hub-meta.mjs`（`BUILTIN_PANELS` 增 `wenyu-bots` 行、「9 个」文案改「10 个」）在 W11 中同步断言；下文「9 个内置」为 H2 当时的历史记录。

### 1.4 单元测试

- `internal/plugins/plugins_test.go` → `TestPanelMetadataValidation`：旧 manifest 兼容、合法 `description/category` 通过、全部 6 个 category 枚举通过、非法 category 400 中文、`description` 121 字符 400 中文且 120 字符（含首尾空白去除后）通过、首尾空白去除。
- `internal/plugins/plugins_panels_meta_test.go` → `TestInstalledPanelMetadataPassthrough`（与主测试同包）：外部 zip 插件携带 `description/category/icon/order` 安装后透传到 `Contributions()`；非法 category 的 zip 安装返回 400 中文。
- `internal/plugins/panelmeta/panelmeta_test.go` → `TestBuiltinPanelsMetadata`（独立测试包，blank-import 10 个内置插件注册 init()，避免污染 `internal/plugins` 的隔离单测）：内置面板 `description/category/title/icon/color/order/builtin` 与映射表逐项一致；`EnabledPanels()` 按 `order` 升序；自定义内置插件的 `description/category` 透传；缺省 category 归一化为 `extension`。

## 2. 面板 Tab 持久化（前端）

依赖 H1 提交的 `lib/ui-prefs.ts`（`7445853`）：`useUiPref<T>(path, fallback) => [value, setValue]`，写入 `settings.ui` 点分路径（防抖 300ms 整体 `PATCH /api/settings { ui: fullObj }`）+ localStorage 备份 `nebula:ui-prefs:v1`，服务端加载由 H1 在 `ConsoleShell` 启动时 `ensureUiPrefsLoaded()` 完成。

### 2.1 改造模式

各面板顶层 Tab 统一替换为：

```tsx
import { useUiPref } from "@/lib/ui-prefs";
...
const [tabPref, setTabPref] = useUiPref<string>("panelTabs.<key>", "<default>");
const tab: TabKey = ["a", "b", ...].includes(tabPref) ? (tabPref as TabKey) : "<default>";
const setTab = React.useCallback((next: TabKey) => setTabPref(next), [setTabPref]);
```

- 只持久化字符串枚举；读到非法值/缺失值回退默认值（不把非法值写回）。
- 既有 `setTab(...)` 调用点、`data-testid`、默认 Tab 均不变；`useCallback` 保持 setter 引用稳定。
- 仅「顶层导航性 Tab」持久化，弹窗/对话框内临时 Tab（如 `PluginsPanel` 安装对话框 `InstallTab` = `sample/upload/url`）不持久化。
- 两处「切换主机时强制重置 Tab」被移除，以免覆盖用户记忆的 Tab（切换主机仍会重置数据并重新加载）：
  - `NginxStatsPanel` 的 `useEffect([activeHostId])` 不再 `setTab("overview")`；
  - `AppManagerPanel` 的 `useEffect([activeHostId])` 不再 `setTab("apps")`。

### 2.2 持久化 key 清单

| 面板组件 | 文件 | key（`settings.ui.panelTabs.<key>`） | 合法值 | 默认 |
| --- | --- | --- | --- | --- |
| NginxPanel | `components/panels/nginx/NginxPanel.tsx` | `nginx` | `sites \| config \| logs \| upstreams` | `sites` |
| NginxStatsPanel | `components/panels/ngstats/NginxStatsPanel.tsx` | `nginx-stats` | `overview \| errors` | `overview` |
| NginxWizardPanel | `components/panels/nginxwiz/NginxWizardPanel.tsx` | `nginx-wizard` | `wizard \| batch \| backups` | `wizard` |
| AppManagerPanel | `components/panels/apphost/AppManagerPanel.tsx` | `apps-manager` | `apps \| ports` | `apps` |
| CronManagerPanel | `components/panels/cronmgr/CronManagerPanel.tsx` | `cron-manager` | `tasks \| system` | `tasks` |
| DockerManagerPanel | `components/panels/dockermgr/DockerManagerPanel.tsx` | `docker-manager` | `containers \| images \| networks \| volumes` | `containers` |
| DatabaseManagerPanel | `components/panels/dbmgr/DatabaseManagerPanel.tsx` | `database-manager` | `databases \| query \| users \| backups` | `databases` |
| MonitorCenterPanel | `components/panels/monitor/MonitorCenterPanel.tsx` | `monitor-center` | `overview \| rules \| channels \| alerts \| f2b` | `overview` |
| StoragePanel | `components/panels/storage/StoragePanel.tsx` | `storage` | `browse \| transfer \| backups \| connections` | `browse` |

盘点后确认**没有顶层 Tab**、因此跳过的面板（未改动）：
- `NginxSslPanel`（`components/panels/ngssl/NginxSslPanel.tsx`）：无顶层 Tab 状态（仅对话框开关与筛选 query）。
- `PluginsPanel`（`plugins/PluginsPanel.tsx`）：仅安装对话框内 `InstallTab`（按要求不持久化）。
- `Snippets` / `AuditLog` / `FileManager`：仅有分类/来源筛选或纯列表，无顶层 Tab。

## 3. 测试与验证

### 3.1 新增脚本

- `scripts/verify-hub-meta.mjs`（端口默认 3209，临时 DATA_DIR，`NEBULA_AUTH_DISABLED=1`，`--skip-build`/`--keep-data`/`--port`）：
  1. `GET /api/plugins/contributions` 的 `panels` 每项含非空 `description`（≤120）、合法 `category`、`icon/color/title/builtin`；
  2. 10 个内置插件面板与映射表完全一致（含 `order/icon/color/title/type/builtin`）并按 `order` 升序；
  3. 上传含自定义 `description/category=monitor` 的外部 iframe 插件 → 安装视图与 contributions 透传字段（`pluginId/color/order/icon`）；
  4. 旧格式 manifest（无新字段）安装成功，`category` 归一化为 `extension`、`icon` 缺省 `Puzzle`；
  5. 非法 `category=bogus` 安装 → HTTP 400 中文错误且不残留；
  6. `description` 121 字符 → 400 中文，120 字符通过。
  结果：**6/6 PASS**。
- `scripts/verify-hub-tabs-ui.mjs`（Playwright + Chromium，端口默认 3421，临时 DATA_DIR，`NEBULA_AUTH_DISABLED=1`；自建 127.0.0.1 测试主机 + 独立端口的本地 s3rver 对象存储连接；`--skip-build`/`--headed`）：
  1. 打开 Nginx 面板（优先 Hub 卡片 `hub-card-plugin-panel:<pluginId>:<panelId>` / `hub-card-<panelId>`，经 `nav-hub` 回 Hub 后点击；若 Hub 尚未落地则回退旧 `nav-plugin-*` / `nav-<key>` / `nav-more` 菜单）→ 切到「日志」→ 断言 `nginx-tab-logs data-active=true`、`nginx-log-lines` 可见、`settings.ui.panelTabs.nginx === "logs"` → 截图 `docs/screenshots/hub/tabs-01-nginx-logs.png` → `page.reload()` → 等待加载（若视图自动恢复则保持，若尚未启用视图记忆则重新进入同一视图）→ 断言仍在「日志」Tab → 截图 `tabs-02-nginx-logs-after-reload.png`；
  2. Storage 面板切到「定时备份」→ 刷新 → `storage-tab-backups data-active=true` 且 `backups-panel` 可见；
  3. Docker 面板切到「镜像」→ 刷新 → `docker-tab-images data-active=true` 且 `docker-images-tab` 可见（等待镜像列表/空态加载后截图）→ 截图 `tabs-03-docker-images-after-reload.png`；
  4. 侧栏不受影响（`sidebar-hosts` 可见且含测试主机）；
  5. 非法存储值回退：写入 `settings.ui.panelTabs.nginx="bogus"`、清空本地缓存后刷新 → 回到默认 `sites`（`nginx-tab-sites data-active=true`，日志内容不可见）；
  6. console error 0 / pageerror 0 / 非预期失败请求 0；结束时清理主机、存储连接、临时服务/s3rver/数据目录。
  结果：**7/7 PASS**。

### 3.2 截图（Read 核对）

- `docs/screenshots/hub/tabs-01-nginx-logs.png`：Nginx 面板「日志」Tab 激活（绿色高亮 + access.log 内容）。
- `docs/screenshots/hub/tabs-02-nginx-logs-after-reload.png`：`page.reload()` 后仍停留在「日志」Tab，内容一致。
- `docs/screenshots/hub/tabs-03-docker-images-after-reload.png`：Docker 面板刷新后仍停留在「镜像」Tab（镜像数徽标与搜索/拉取区可见）。

### 3.3 回归结果

| 命令 | 结果 |
| --- | --- |
| `go build ./...` | PASS |
| `go vet ./...` | PASS |
| `go test ./internal/...` | PASS（含 `internal/plugins`、`internal/plugins/panelmeta` 等全部包） |
| `npx tsc --noEmit` | PASS（0 error） |
| `npm run build:web` | PASS（由 `verify-hub-tabs-ui.mjs` / 构建步骤验证） |
| `node scripts/verify-hub-meta.mjs` | 6/6 PASS |
| `node scripts/verify-hub-tabs-ui.mjs` | 7/7 PASS |
| `node scripts/verify-plugins.mjs` | 22/22 PASS（新增 panels 均带 description/category 断言） |
| `node scripts/verify-nginx-ui.mjs` | 12/12 PASS |
| `node scripts/verify-settings-ui.mjs` | 18/18 PASS |
| `node scripts/verify-ngstats-ui.mjs` | 8/8 PASS |
| `node scripts/verify-apphost-ui.mjs` | 9/9 PASS |
| `node scripts/verify-dockermgr-ui.mjs` | 14/14 PASS |
| `node scripts/verify-nginxwiz-ui.mjs` | 8/8 PASS |
| `node scripts/verify-plugins-ui.mjs` | 17/18 PASS，1 项失败为**既有断言过期**（与本次改动无关）：`确认卸载 hello-panel` 期望剩余卡片 `cards === 3`（nginx + theme-neon + sysinfo-sidecar），但随后合并的 8 个内置插件（计划任务/数据库/Docker/监控告警/SSL 证书/访问统计/建站向导/应用管理）也渲染 `plugin-card-*`，实际为 11。已确认提交 `3454a86` 中该断言即为 `=== 3`，本次未修改该脚本业务断言。 |

> 注：运行既有 UI 脚本会重写其 `docs/screenshots/<module>/` 下截图与 `report.json`；这些产物已还原为提交前状态，未纳入 H2 提交。H2 仅提交 `docs/screenshots/hub/tabs-*.png`。
> 运行 `verify-hub-tabs-ui.mjs` 时 H1 的 Hub 尚未合入（主 worktree 中 `ConsoleShell` 仍为旧导航）；脚本已内置 `hub-card-*` → `nav-hub`+卡片 → `nav-*` → `nav-more` 的逐级回退，H1 合入后可直接走 Hub 卡片路径。视图自动恢复同样为「有则验证恢复、无则重新进入同视图后验证 Tab 记忆」的兼容策略。

## 4. 共享文件改动点（H2 所有）

- `internal/plugins/builtin/builtin.go`：`Panel` 新增 `Description`/`Category`。
- `internal/plugins/manifest.go`：`PanelSpec` 新增字段；`PanelCategoryLabels`、`panelCategoryOrder`、`PanelDescriptionMaxRunes`；`ValidateManifest` 面板循环校验/归一化。
- `internal/plugins/plugins_test.go`、`internal/plugins/plugins_panels_meta_test.go`、`internal/plugins/panelmeta/panelmeta_test.go`：新增单测。
- `internal/{nginx,nginxwiz,ngssl,ngstats,apphost,cronmgr,dockermgr,dbmgr,monitor}/builtin.go`：各 1 行 Panels 定义补充 `Description`/`Category`。
- `components/plugins/types.ts`：`PluginPanelSpec` 新增 `description?`/`category?`。
- `components/panels/{nginx/NginxPanel,ngstats/NginxStatsPanel,nginxwiz/NginxWizardPanel,apphost/AppManagerPanel,cronmgr/CronManagerPanel,dockermgr/DockerManagerPanel,dbmgr/DatabaseManagerPanel,monitor/MonitorCenterPanel,storage/StoragePanel}.tsx`：import + Tab 状态（`useState` → `useUiPref` + 枚举校验）；`NginxStatsPanel` / `AppManagerPanel` 移除切主机强制重置 Tab 的 2 行。
- `scripts/verify-plugins.mjs`：contributions 步骤补充面板 `description/category` 断言。
- `scripts/verify-hub-meta.mjs`、`scripts/verify-hub-tabs-ui.mjs`：新增。
- `docs/GO-hub-panels.md`、`docs/screenshots/hub/tabs-*.png`：新增。

未修改（按要求留给 H1 或未动）：`components/layout/ConsoleShell.tsx`、`TopBar.tsx`、`Sidebar.tsx`、`components/hub/**`、`lib/ui-prefs.ts`、`components/CommandPalette.tsx`、`scripts/ui-verify.mjs`、`scripts/verify-hub-ui.mjs`、`internal/api/plugins.go`（`handlePluginContributions` 直接输出 `s.plugins.Contributions()`，无需改动）。
