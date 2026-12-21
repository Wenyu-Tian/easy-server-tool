# GO-hub — 功能大全 Hub + 导航瘦身 + 布局记忆（H1 前端主改造）

> 对应需求：顶部导航栏原有 17+ 个平铺视图标签（含 10 个插件面板）过长过乱；改为桌面式「**功能大全**」卡片网格（分类、图标、说明、搜索、常用固定、自定义隐藏/排序），并**记住布局**：当前视图刷新后保留、功能大全个性化保留、侧栏折叠/筛选保留、各面板 Tab 保留（面板 Tab 由 H2 通过同一 `lib/ui-prefs.ts` 模块实现，见 [`docs/GO-hub-panels.md`](./GO-hub-panels.md)）。

提交：
- `7445853` feat(ui-prefs): shared `settings.ui` preference store
- `9d5f476` feat(hub): 功能大全 Hub view, slimmed top navigation, ui.lastView/sidebar persistence, nav-compat for UI scripts
- （本文件与脚本微调随后续提交）

---

## 1. 架构与文件清单

### 新增 / 修改文件（H1 拥有）

| 文件 | 说明 |
| --- | --- |
| `lib/ui-prefs.ts`（新） | 通用 UI 偏好持久化模块：`ensureUiPrefsLoaded()`、`getUiPref<T>(path, fallback)`、`setUiPref(path, value)`、`removeUiPref`、`subscribeUiPrefs(fn)`、`useUiPref<T>(path, fallback)`、`useUiPrefsSnapshot()`、`flushUiPrefsSave()` |
| `components/hub/HubView.tsx`（新） | 功能大全视图 `HubView`（default + named export）：卡片数据表、分类 chips、搜索、常用固定、编辑模式（固定/隐藏/上移下移/HTML5 拖拽）、右键菜单、恢复默认 |
| `src/styles/globals.css` | 追加 Hub 专用少量样式：`.hub-grid`（`repeat(auto-fill, minmax(168px,1fr))`，≤480px 2 列）、`.hub-tile`（圆角 14 / 渐变 / hover 上浮青色描边）、`.hub-chip-on`（青色渐变选中）、拖拽高亮 |
| `components/layout/ConsoleShell.tsx` | `ViewKey` 增加 `"hub"`；默认首页 dashboard（仪表盘），`lastView` 恢复校验（无记录/非法/插件不存在时回退 dashboard）；顶栏快捷项 5 个 + 当前视图占位 chip + 「更多」下拉（保留全部旧 `nav-*` / `nav-plugin-*` testid）；`Alt+1..5` 映射快捷项；渲染 `<div data-testid="view-hub"><HubView/></div>` |
| `components/layout/Sidebar.tsx` | `group` / `statusFilter` / `collapsed` 改读写 `useUiPref("sidebar.group" / "sidebar.statusFilter" / "sidebar.collapsedGroups")`；`query` 仍为本地瞬时状态（不持久化）；分组折叠按钮新增 `data-testid="sidebar-group-toggle-<g>"`、`data-collapsed`、`aria-expanded` |
| `components/CommandPalette.tsx` | 「页面导航」补全：功能大全(hub)、网盘、端口转发、批量执行、插件管理，以及 `/api/plugins/contributions` 返回的全部插件面板（`plugin-panel:<pluginId>:<panelId>`） |
| `lib/nebula-events.ts` | `NebulaView` 类型与 `NEBULA_VIEW_LABELS` 补全 hub/storage/forwards/batch/plugins |
| `scripts/lib/nav-compat.mjs`（新） | 旧 UI 脚本导航兼容 helper：`clickNavTestId(page, testId)`、`hasNavEntry(page, testId)` |
| `scripts/verify-hub-ui.mjs`（新） | Hub + 导航 + 布局记忆 Playwright 验收（端口 3420，17 项） |
| `docs/screenshots/hub/*.png` | 12 张 Hub 验收截图（`01`–`10` 与 `03b`、`04-navigated-more`） |

### 未修改（H2 负责）

`internal/**`、`components/plugins/types.ts`、`components/plugins/nativePanels.tsx`、各业务面板 `components/panels/**`（H2 已通过 `useUiPref("panelTabs.<key>", ...)` 接入 Tab 持久化）。

---

## 2. Hub 视图设计

### 2.1 布局

- 容器：`view-hub`（滚动容器）→ `hub-root`（圆角 16 卡片容器：深色渐变 `linear-gradient(180deg, rgba(12,20,40,.92), rgba(6,10,22,.96))` + 1px `rgba(148,178,255,.14)` 边框 + 顶部青/紫径向光晕，叠加在全局 `.app-backdrop` / `.grid-bg` 之上，不冲突）。
- 头部：`MISSION CONTROL / 功能大全` 标题 + 副标题 + 搜索框（`input-hub-search`，右侧 `Ctrl K` 快捷按钮打开全局命令面板，输入时显示清除按钮） + 右侧 `自定义布局`（`btn-hub-customize`）与 `恢复默认`（`btn-hub-reset`）。
- 常用固定区：`hub-pinned`，紧凑胶囊（`hub-pinned-item-<key>`），默认固定 `["dashboard","terminal","files","software","plugin-panel:nginx:nginx"]`（不存在的 key 自动忽略）；编辑模式下胶囊右侧出现取消固定按钮 `btn-hub-unpin-<key>`。
- 分类 chips：`hub-category-all` + `hub-category-<id>`（`core|hosts|web|data|monitor|extension`），带数量徽标；选中为青色渐变（`.hub-chip-on`）。
- 分类分区：`hub-section-<cat>`，标题 + 渐变小横线 + 分隔线 + 数量。
- 卡片网格：`hub-grid`，`auto-fill minmax(168px,1fr)`；≤480px 固定 2 列。
- 卡片（`article`）：`data-testid="hub-card-<key>"`、`data-nav-testid="<旧 nav testid>"`、`data-category`、`data-edit-mode`、`data-dragging`、`data-dragover`；图标色块（`${color}24` 背景 + 同色 18px 发光）、名称、两行描述、右上角标（`核心` 青色 / `插件` 紫色）、核心卡片青色边框。hover 上浮 2px + 青色描边/光晕。
- 底部说明：`hub-footer-count`「共 N 个功能 · 当前筛选 M 个」+ 操作提示。
- 空状态：`hub-empty`（搜索无结果或分类为空）+ `btn-hub-clear-filters`。

### 2.2 卡片数据与分类表（17 个内置 + 动态插件面板）

内置 10 个功能静态写全（标题 / 描述 / 分类 / 颜色 / 图标 / 关键词 / 角标）：

| key | 标题 | 描述 | 分类 | 颜色 | 图标 | 角标 |
| --- | --- | --- | --- | --- | --- | --- |
| `dashboard` | 仪表盘 | 主机健康、资源指标与会话动态 | `core` | `#22d3ee` | LayoutDashboard | 核心 |
| `terminal` | 终端 | 多标签 SSH 交互会话 · 心跳保活 | `core` | `#a78bfa` | Terminal | 核心 |
| `files` | 文件管理 | SFTP 浏览 · 代码编辑预览 · 传输 | `core` | `#34d399` | FolderOpen | 核心 |
| `software` | 软件中心 | Claude Code / Codex / npm 一键装 | `core` | `#fbbf24` | PackageOpen | 核心 |
| `storage` | 网盘 / 对象存储 | S3 兼容 · 远程互传 · 定时备份 | `data` | `#34d399` | Cloud | — |
| `forwards` | 端口转发 | 本地 -L / 远程 -R / 动态 SOCKS5 | `hosts` | `#60a5fa` | Network | — |
| `batch` | 批量执行 | 多主机并发下发命令与结果汇总 | `hosts` | `#22d3ee` | ListChecks | — |
| `snippets` | 快捷命令 | 常用命令库 · 一键发送到终端 | `hosts` | `#fbbf24` | Zap | — |
| `audit` | 会话记录 | 操作审计 · 终端录制回放 | `monitor` | `#fb7185` | ScrollText | — |
| `plugins` | 插件管理 | 安装/启用 · 主题/命令/工具扩展 · SDK | `data` | `#a78bfa` | Puzzle | — |

动态插件面板：来自 `ConsoleShell` 的 `pluginPanels`（`GET /api/plugins/contributions`，排除与内置静态 key 重名的面板）。
- key：`plugin-panel:<pluginId>:<panelId>`（例：`plugin-panel:nginx:nginx`、`plugin-panel:monitor-center:monitor-center`）。
- `data-testid="hub-card-plugin-panel:nginx:nginx"`，`data-nav-testid="nav-plugin-nginx"`。
- 分类 / 描述 / 图标 / 颜色**优先读取贡献元数据**（H2 的 `category` / `description` / `icon` / `color`）；缺失时回退静态映射表 `PLUGIN_PANEL_DEFAULTS`（保证在 H2 元数据提交前也正确分类）：

| panelId | 标题 | 分类 | 描述 | 颜色 | 图标 | order |
| --- | --- | --- | --- | --- | --- | --- |
| `nginx` | Nginx | `hosts` | 站点 / 主配置 / 日志 / 上游负载均衡 | `#a78bfa` | Globe | 60 |
| `nginx-wizard` | 建站向导 | `web` | 静态 / PHP / Node / Java / Go 一键建站 | `#34d399` | Wand2 | 62 |
| `nginx-ssl` | SSL 证书 | `web` | Let's Encrypt / 自签 / 上传 · 到期提醒 | `#34d399` | ShieldCheck | 63 |
| `nginx-stats` | 访问统计 | `web` | PV/UV · 状态码 · Top 路径 · 趋势图 | `#22d3ee` | BarChart3 | 64 |
| `apps-manager` | 应用管理 | `web` | Node/Java/Go/Python 应用托管 | `#60a5fa` | Boxes | 65 |
| `cron-manager` | 计划任务 | `web` | systemd timer · Cron 表达式 · 立即执行 | `#fbbf24` | CalendarClock | 66 |
| `docker-manager` | Docker | `web` | 容器 / 镜像 / 网络 / 卷 可视化管理 | `#f472b6` | Container | 67 |
| `database-manager` | 数据库 | `data` | PostgreSQL / MySQL · SQL 控制台 · 备份 | `#22d3ee` | Database | 70 |
| `monitor-center` | 监控告警 | `monitor` | 指标趋势 · 阈值规则 · Webhook 通知 | `#a78bfa` | Activity | 68 |
| `wenyu-bots` | Bots | `extension` | 多 bot 会话 · 项目工作区 · 任务编排 · Needs you | `#22d3ee` | Bot | 72 |

未识别插件面板 → `extension` 扩展分类，标题取 `contribution.title`，图标按 lucide 名映射，未知回退 `Puzzle`，角标 `插件`。

> 更新（wenyu-bots）：内置插件面板由 9 个增至 **10 个**（新增 `wenyu-bots`，标题「Bots」，分类 `extension`，图标 `Bot`，颜色 `#22d3ee`，`Order: 72`，`FullBleed: true`）。`wenyu-bots` 来自 `/api/plugins/contributions`，卡片的真实分类/描述/图标/颜色取贡献元数据；`PLUGIN_PANEL_DEFAULTS["wenyu-bots"]` 仅作缺省回退。其 `FullBleed` 视图在 `ConsoleShell` 中启用 48px rail 形态（见 [`docs/GO-wenyu.md`](./GO-wenyu.md) 与 [`docs/PLUGIN-SDK.md`](./PLUGIN-SDK.md) §10）。下文第 6 节记录的验收数字（如「9 个 `nav-plugin-*`」「20 条页面导航」）为 H1/H2 当时的历史结果，加入第 10 个内置面板后相应 +1；`verify-hub-meta.mjs` 的 `BUILTIN_PANELS` 与「10 个」文案、`internal/plugins/panelmeta/panelmeta_test.go` 的期望行由 W11 同步更新。

分类展示顺序：`core → hosts → web → data → monitor → extension`。

### 2.3 交互

- **点击卡片**：`onNavigate(key)`（插件面板走 `plugin-panel:<pluginId>:<panelId>`）；编辑模式下不触发导航。
- **分类 chips**：单选过滤（`all` 或某分类），卡片数量按真实可见（未隐藏）卡片统计。
- **搜索**（`input-hub-search`）：匹配标题 / 描述 / key / 旧 testid / 关键词 / 分类标签，空格分词全部命中；无结果展示 `hub-empty`。
- **编辑模式**（`btn-hub-customize`，再点「完成」退出）：
  - 每张卡片显示控制条：固定（`btn-hub-pin-<key>`，`data-active`）、上移（`btn-hub-move-up-<key>`）、下移（`btn-hub-move-down-<key>`）、隐藏（`btn-hub-hide-<key>`）；卡片 `draggable=true`，左侧拖拽手柄图标。
  - 隐藏后卡片从分区移除；编辑模式底部出现「已隐藏（N）」恢复区（`hub-hidden-section` / `hub-hidden-item-<key>` / `btn-hub-show-<key>`）。
  - 排序：仅同分类内移动；原生 HTML5 拖拽（`dragstart` 记录 key → `dragover` 高亮 `data-dragover` → `drop` 按指针相对卡片中线位置插入前/后），同时提供上移/下移按钮（移动端/测试可靠）。排序结果写入 `order`（全局 key 顺序，仅覆盖自定义键，其余按默认顺序）。
  - 常用胶囊在编辑模式下可直接取消固定（`btn-hub-unpin-<key>`）。
- **右键菜单**（非编辑模式右键卡片）：`hub-ctx-menu`（固定/取消固定 `hub-ctx-pin`、隐藏 `hub-ctx-hide`、进入自定义 `hub-ctx-customize`）；点击外部 / Esc / 滚动关闭。
- **恢复默认**（`btn-hub-reset`）：`pinned = DEFAULT_PINNED_KEYS`、`hidden = []`、`order = []`，清空搜索/分类并退出编辑模式。
- **窄屏**：≤480px 卡片 2 列；顶栏快捷项在 `<sm` 仅显示 hub 图标，其余快捷项隐藏文字；「更多」下拉保留。

---

## 3. 导航瘦身（ConsoleShell）

### 3.1 顶栏视图标签栏（`data-testid="view-tabs"` 保留）

- **快捷项 5 个**（顺序固定）：`nav-hub`（功能大全）、`nav-dashboard`（仪表盘）、`nav-terminal`（终端）、`nav-files`（文件管理）、`nav-software`（软件中心）。样式沿用原有渐变选中 + 底部发光条；terminal/files 徽标计数保留。
- **当前视图占位 chip**（`nav-current-view`，`data-view-key`）：当当前视图不是 5 个快捷项之一时显示（「更多」中的内置视图或任意插件面板），高亮样式 + 当前视图名/图标（插件面板附「插件」小徽标）；点击返回 Hub（`navigate("hub")`）。
- **「更多」下拉**（`nav-more` + Radix `DropdownMenuContent` 门户渲染，`nav-more-menu`）：
  - 更多功能：`nav-storage`、`nav-forwards`、`nav-batch`、`nav-snippets`、`nav-audit`、`nav-plugins`（带当前项高亮）。
  - 插件面板：`nav-plugin-<panelId>`（`data-plugin-id`，附「插件」徽标）。
  - 全部旧 `nav-*` / `nav-plugin-*` testid 在菜单展开时**唯一**存在（Hub 卡片使用 `hub-card-<key>`，避免 Playwright strict mode 重复）。
- 右侧当前视图描述提示（`2xl:flex`）保留。
- 专注模式（终端 `Ctrl+Shift+Enter`）隐藏整个 TopBar + 视图标签栏的行为不变；终端侧栏折叠窄条不变。

### 3.2 Hub 渲染

```tsx
{view === "hub" && (
  <div className="h-full overflow-y-auto scrollbar-thin" data-testid="view-hub">
    <HubView pluginPanels={pluginPanels} view={view} hosts={hosts}
             onNavigate={(v) => navigate(v)}
             onOpenTerminalSettings={() => setTerminalSettingsOpen(true)} />
  </div>
)}
```

### 3.3 快捷键

- `Alt+1` 功能大全（hub）
- `Alt+2` 仪表盘（dashboard）
- `Alt+3` 终端（terminal）
- `Alt+4` 文件管理（files）
- `Alt+5` 软件中心（software）
- 其余不再映射（tooltip 同步显示新 `Alt+N`）。
- `Ctrl/Cmd+K` 全局命令面板；`Alt+B` 终端侧栏折叠；`Ctrl+Shift+Enter` 专注模式——均保持不变。

### 3.4 命令面板（CommandPalette）

- 「页面导航」：功能大全(hub)、仪表盘、终端、文件管理、软件中心、网盘、端口转发、批量执行、快捷命令、会话记录、插件管理，以及 `GET /api/plugins/contributions` 的全部插件面板（`plugin-panel:<pluginId>:<panelId>`，图标/颜色/描述取贡献元数据，`data-testid="command-palette-item-nav-plugin-<pluginId>-<panelId>"`）。
- `onNavigate` 类型放宽为 `NebulaView | plugin-panel:${string}`；`ConsoleShell` 侧 `isViewKey` 已支持 `plugin-panel:`。

---

## 4. 持久化 schema（`settings.ui`）

`internal/api/settings.go` 的 `PATCH /api/settings` 对**顶层字段**做一层合并：`{ui:{...}}` 会**整体替换**旧 `ui`。`lib/ui-prefs.ts` 在内存中维护**完整 ui 对象**，每次 `setUiPref` 更新嵌套路径后防抖 300ms 整体 `PATCH { ui: fullUiObj }`，同时写 localStorage 备份 `nebula:ui-prefs:v1`（`{ ui, savedAt }`）。

```jsonc
{
  "ui": {
    "lastView": "hub",                       // 上次视图：内置 ViewKey 或 "plugin-panel:<pluginId>:<panelId>"
    "hub": {
      "pinned": ["dashboard", "terminal", "files", "software", "plugin-panel:nginx:nginx"],
      "hidden": [],                           // 隐藏的卡片 key
      "order": []                             // 自定义排序后的全局 key 顺序（仅含参与排序的 key）
    },
    "sidebar": {
      "group": "__all__",                     // 主机分组筛选；保存值不存在时回退 __all__
      "statusFilter": "all",                  // all | online | offline | unknown
      "collapsedGroups": { "生产环境": true }  // 分组折叠 map
      // query（主机搜索词）不持久化，刷新后为空
    },
    "panelTabs": {                            // 由 H2 各面板写入（同一模块/同一 ui 对象）
      "nginx": "logs",
      "storage": "backups",
      "docker-manager": "images"
    }
  }
}
```

加载与校验流程：
1. `ensureUiPrefsLoaded()`：模块初始化即同步读取 localStorage 备份（避免首屏闪烁）；挂载后 `GET /api/settings` 读 `settings.ui`。服务端有则采用服务端；服务端无但本地有则沿用本地并回写；都无则 `{}`。加载期间发生的本地写入（`pendingWrites`）叠加在服务端数据之上。
2. `ConsoleShell` 初始 `view` 同步取本地备份的 `lastView`（若是内置 key 直接用；若是 `plugin-panel:` 先展示 hub 占位），随后 `Promise.race(ensureUiPrefsLoaded(), 3s)` 完成后按服务端值校正：
   - 内置 key 且 `BASE_VIEW_KEYS.includes` → 采用；
   - `plugin-panel:` → 等 `pluginPanels` 加载完成（`pluginPanelsLoaded`）后校验该面板存在 → 存在则采用，否则回退 `hub`；
   - 其它非法值 → 回退 `hub`。
   - 恢复完成前渲染 `workspace-restoring` 加载骨架，不渲染错误视图、不写 `lastView`。
3. `navigate(key)` 更新 state，并在 `viewRestored` 后自动 `setUiPref("lastView", view)`；`pagehide` 时 `flushUiPrefsSave()`。
4. 插件被禁用/卸载后若停留在其面板视图，仍回到 `plugins`（原逻辑保留，恢复完成前不触发）。
5. 与 `settings.terminal`（`TerminalAppearance` / `TerminalChrome` 使用）顶层键互不影响。

---

## 5. 旧 testid 兼容与修改的既有脚本

### 5.1 兼容方案

- Hub 卡片：`data-testid="hub-card-<key>"` + **`data-nav-testid="nav-<key>"` / `data-nav-testid="nav-plugin-<panelId>"`**（唯一，不重复旧 testid）。
- 顶栏快捷项：`nav-hub`、`nav-dashboard`、`nav-terminal`、`nav-files`、`nav-software`（始终可见）。
- 顶栏「更多」下拉展开时渲染其余内置 `nav-*` 与全部 `nav-plugin-*`（旧 testid 唯一）。
- 例外：`nav-hub` 为新增。

旧脚本统一改用 `scripts/lib/nav-compat.mjs`：
- `clickNavTestId(page, testId)`：① 可见的 `[data-testid=testId]`（快捷项 / 当前菜单项）→ ② 当前 Hub 卡片 `[data-nav-testid=testId]` → ③ 点 `nav-hub` 回 Hub 再点卡片 → ④ 展开 `nav-more` 点菜单项。
- `hasNavEntry(page, testId)`：不改视图；检查可见 testid / Hub 卡片 / 内置 key 恒存在 / 插件面板查 `/api/plugins/contributions`。

### 5.2 修改的既有脚本清单（仅导航 helper / 初始视图断言 / 过时计数断言）

| 脚本 | 修改内容 |
| --- | --- |
| `scripts/ui-verify.mjs` | `clickNav` 改为调用 `clickNavTestId`；阶段 A 在断言仪表盘空状态前先经 `clickNav(page,"dashboard")` 进入仪表盘（默认首页现为仪表盘，Hub 仍可从 nav-hub 进入） |
| `scripts/verify-dialogs-ui.mjs` | `clickNav` 改为调用 `clickNavTestId`；「分享链接」步骤改为点击 `storage-tab-browse`（原硬编码 `storage-tab-browser` 不存在，H2 面板 Tab 持久化后会停留在「定时备份」Tab，导致 `storage-upload-input` 不可见） |
| `scripts/verify-auth-ui.mjs` | `waitLoggedIn` 等待 `view-hub`（登录后首页为功能大全）；登录成功断言改为 `view-hub`，标题/返回值文案同步 |
| `scripts/verify-stability-ui.mjs` | 起始先等待 `hub-root` 再点击 `nav-dashboard` 进入仪表盘（数据备份卡片在仪表盘底部） |
| `scripts/verify-apphost-ui.mjs` | `openAppsPanel` 改用 `clickNavTestId("nav-plugin-apps-manager")` |
| `scripts/verify-cronmgr-ui.mjs` | `openCronPanel` 改用 `clickNavTestId("nav-plugin-cron-manager")` |
| `scripts/verify-dbmgr-ui.mjs` | `openDbPanel` 改用 `clickNavTestId("nav-plugin-database-manager")` |
| `scripts/verify-dockermgr-ui.mjs` | `openDockerPanel` 改用 `clickNavTestId("nav-plugin-docker-manager")` |
| `scripts/verify-monitor-ui.mjs` | `openMonitorPanel` 改用 `clickNavTestId("nav-plugin-monitor-center")` |
| `scripts/verify-nginx-ui.mjs` | `openNginxPanel` 改用 `clickNavTestId("nav-plugin-nginx")` |
| `scripts/verify-nginxwiz-ui.mjs` | 建站向导入口改用 `clickNavTestId("nav-plugin-nginx-wizard")` |
| `scripts/verify-ngssl-ui.mjs` | SSL 证书入口改用 `clickNavTestId("nav-plugin-nginx-ssl")` |
| `scripts/verify-ngstats-ui.mjs` | `openStatsPanel` 改用 `clickNavTestId("nav-plugin-nginx-stats")` |
| `scripts/verify-plugins-ui.mjs` | 所有 `nav-plugins` / `nav-plugin-*` / `nav-snippets` 点击改用 `clickNavTestId`；「导航出现/消失」断言改为 `hasNavEntry`（hello-panel 卡片改为检查 `hub-card-plugin-panel:hello-panel:hello`，含 Hello 文本）；**过时断言修复**：卸载 hello-panel 后卡数原断言 `=== 3`（已过期：后续合并的 8 个内置插件也渲染 `plugin-card-*`，实际 11），改为「非内置插件卡片 = 2（theme-neon + 已禁用 sysinfo-sidecar）且内置卡片 ≥ 9」 |
| `scripts/verify-security-ui.mjs` | 全视图切换循环改用 `clickNavTestId(nav)` |
| `scripts/verify-web.mjs` | `NAVS` 增加 `hub → view-hub`；首页断言改为功能大全 Hub（`hub-root`，截图 `W-01-hub.png`），再点 `nav-dashboard` 断言仪表盘；导航入口检查改为 Hub 卡片 `data-nav-testid`；逐项点击改用 `clickNavTestId` |

未修改（快捷项仍可见，无需改动）：`verify-collapse-ui.mjs`、`verify-settings-ui.mjs`、`verify-context-tmux-ui.mjs`、`verify-install-versions-ui.mjs`、`verify-ux-ui.mjs`（仅点击 `nav-terminal` / `nav-files` / `nav-software`）。

---

## 6. 验证结果

环境：Ubuntu · Chromium headless (playwright-core) · 各脚本独立端口 + 临时 DATA_DIR + `NEBULA_AUTH_DISABLED=1`（`verify-auth-ui.mjs` 除外，开启鉴权）。

| 命令 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 0 error |
| `npm run build:web` | ✓ built，`sync-webui 94 files` |
| `go build ./...` | OK |
| `go test ./internal/...` | 全部 PASS（含 `internal/plugins`、`internal/api`、`internal/store` 等） |
| `node scripts/verify-hub-ui.mjs` | **17/17 PASS**，12 张截图，console error 0 / pageerror 0 / 失败请求 0 |
| `node scripts/ui-verify.mjs` | **83/83 PASS**（89 张截图） |
| `node scripts/verify-plugins-ui.mjs` | **18/18 PASS**（14 张截图） |
| `node scripts/verify-nginx-ui.mjs` | 12/12 PASS |
| `node scripts/verify-nginxwiz-ui.mjs` | 8/8 PASS |
| `node scripts/verify-ngssl-ui.mjs` | 10/10 PASS |
| `node scripts/verify-ngstats-ui.mjs` | 8/8 PASS |
| `node scripts/verify-apphost-ui.mjs` | 9/9 PASS |
| `node scripts/verify-cronmgr-ui.mjs` | 11/11 PASS |
| `node scripts/verify-dockermgr-ui.mjs` | 14/14 PASS |
| `node scripts/verify-dbmgr-ui.mjs` | 12/12 PASS |
| `node scripts/verify-monitor-ui.mjs` | 9/9 PASS |
| `node scripts/verify-collapse-ui.mjs` | 17/17 PASS |
| `node scripts/verify-settings-ui.mjs` | 18/18 PASS |
| `node scripts/verify-context-tmux-ui.mjs` | 28/28 PASS |
| `node scripts/verify-dialogs-ui.mjs` | 15/15 PASS |
| `node scripts/verify-ux-ui.mjs` | 16/16 PASS |
| `node scripts/verify-auth-ui.mjs` | 14/14 PASS（登录后首页 view-hub） |
| `node scripts/verify-security-ui.mjs` | 11/11 PASS |
| `node scripts/verify-stability-ui.mjs` | 6/6 PASS |
| `node scripts/verify-install-versions-ui.mjs` | 11/11 PASS |
| `node scripts/verify-web.mjs`（base-url 临时服务） | 24/24 PASS |
| `node scripts/verify-hub-tabs-ui.mjs`（H2，联调复验） | 7/7 PASS |

> 说明：所有既有脚本文件在修改后均以 `--skip-build` 方式复用已构建的最新二进制（`/tmp/nebula-*-ui-verify` 已同步为最新构建）运行；首次全量构建在 `verify-hub-ui.mjs` 无 `--skip-build` 运行时完成。

### Hub 验收项（`scripts/verify-hub-ui.mjs`，端口 3420）

1. 默认首页为仪表盘（dashboard）；点击 nav-hub 进入功能大全 Hub：`view-hub`/`hub-root`、5 个快捷项 + `nav-more`、`nav-storage` 不平铺、常用胶囊（仪表盘/终端/文件管理/软件中心/Nginx）、7 个分类 chips、5 个分区、≥18 张卡片、`data-category`/`data-nav-testid`、卡片圆角 14px、搜索/自定义/恢复默认按钮。
2. 分类切换 `hub-category-web` → 仅 Web 服务 6 张卡片（建站向导/SSL 证书/访问统计/应用管理/计划任务/Docker）。
3. 搜索 `docker` → 仅 Docker 1 张；无结果 → `hub-empty`。
4. 点击 Nginx 卡片 → `view-plugin-nginx`、`plugin-panel-nginx-nginx` 渲染、`nav-current-view` 占位 chip 显示 Nginx；「更多」菜单含 6 个内置 `nav-*` + 9 个 `nav-plugin-*`（唯一）。
5. 占位 chip 返回 Hub；`nav-dashboard` 进入仪表盘。
6. 刷新保持仪表盘（`settings.ui.lastView`）；刷新保持插件面板视图（等待面板列表校验）；非法 `lastView`（不存在的插件面板）回退 Hub。
7. 自定义：隐藏 batch、固定 audit、core 上移 files、原生 HTML5 拖拽 hosts 的 snippets 到 forwards 前 → 截图；刷新后 hidden/pinned/order 全部保留（清 localStorage 前验证服务端 `ui.hub` 已保存）；再清 localStorage 后断言仍从服务器恢复（由第 7 项 `waitSettingsSaved` 服务端校验 + 第 12 项侧栏清 localStorage 刷新验证）。
8. 恢复默认：batch 重新出现、audit 取消固定、core 顺序还原、服务端 `hidden=[] order=[]`。
9. 侧栏分组折叠 → 清 localStorage 备份 → 刷新 → 分组仍折叠（从 `settings.ui.sidebar.collapsedGroups` 恢复）。
10. 命令面板含 Hub + 插件面板（20 条页面导航），搜索 Docker 回车进入 `view-plugin-docker-manager`。
11. 窄屏 390×844：core 4 张卡片 2 列 2 行、无横向溢出、`nav-hub` 可见。
12. 全局：console error 0 / pageerror 0 / 非预期失败请求 0。

### 截图清单（`docs/screenshots/hub/`）

| 文件 | 内容 |
| --- | --- |
| `01-hub.png` | 功能大全 Hub（经 nav-hub 进入，1440×900） |
| `02-category-web.png` | Web 服务分类筛选 |
| `03-search.png` | 搜索 `docker` 过滤结果 |
| `03b-search-empty.png` | 搜索无结果空状态 |
| `04-navigated.png` | 顶栏快捷项进入仪表盘（其余标签已收起） |
| `04-navigated-more.png` | 顶栏「更多」下拉展开（更多内置 + 插件面板） |
| `05-reload-keeps-view.png` | 刷新后仍停留在上次视图（仪表盘） |
| `06-customize.png` | 编辑模式（隐藏 batch、固定 audit、排序后的卡片控制条） |
| `07-after-reload-custom.png` | 刷新后自定义配置保留（batch 隐藏、audit 固定在常用、顺序保留） |
| `08-reset.png` | 恢复默认后的 Hub |
| `09-sidebar-state.png` | 侧栏分组折叠持久化 |
| `10-mobile-hub.png` | 窄屏 390×844 Hub（2 列） |

（另有 H2 的 `tabs-*.png` 同目录）。

---

## 7. 已知边界与后续

- 卡片与旧导航 testid 唯一性：顶栏快捷项 + 「更多」菜单项 + Hub 卡片三者不会同时渲染同名 `nav-*`（卡片只用 `data-nav-testid`）。
- 拖拽排序仅在编辑模式下生效且限制在同一分类内；跨分类顺序以全局 `order` 记录但 UI 按分类分区展示。
- `settings.ui` 上限 16KB（后端限制）：目前字段很小；若插件面板极多可考虑精简。
- `verify-plugins-ui.mjs` 中「卸载后剩 3 个插件」为基线中已过期的计数断言（基线 `3454a86` 即为 `=== 3`，但当时已合并 9 个内置插件），本次按「非内置 = 2 + 内置 ≥ 9」修正并在上表记录。
