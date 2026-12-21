# 终端界面折叠 / 专注模式（标签栏 · 头部栏 · 底部状态栏 · 侧栏）

> 对应 owner 反馈：终端工作区顶部标签行、主机信息/操作头部栏、底部状态栏占用过多垂直空间，需要可折叠，让终端区域最大化。
> 交付：三段独立折叠 + 头部栏三档（展开 / 紧凑 / 折叠）+ 侧栏折叠窄条 + 一键专注模式（Zen）+ 设置面板「界面布局」分区 + `terminal.layout` 持久化 + 真实浏览器验证脚本。

## 1. 功能概览

| 区域 | 展开（默认） | 紧凑 / 折叠 | 入口（data-testid） |
| --- | --- | --- | --- |
| **终端标签栏** `terminal-tab-bar` | 整行多标签（高 48px），高亮当前标签、关闭按钮、新建下拉、SFTP、外观、侧栏、标签折叠、专注模式 | 折叠为 32px 紧凑条：当前标签胶囊（可点击下拉快速切换全部标签 + 新建标签快捷入口）+ 标签数徽标 `tabbar-tab-count`（如 `1`）+ 小图标按钮（新建 / SFTP / 侧栏 / 展开 / 专注） | 折叠：`btn-toggle-tab-bar`；折叠态切换：`tabbar-collapsed-switcher`、`tabbar-collapsed-item-<sid>`；快捷新建：`btn-new-tab` |
| **主机信息/操作头部栏** `terminal-header-<tabId>` | **full**：完整两行（主机名 + 连接状态徽章 + `user@host:port` + 时长 / 尺寸 / 延迟）+ 文字按钮（搜索 / 复制 / 外观 / 粘贴 / 清屏 / 断开|重连 / 复制标签 / 关闭）（高 61px） | **compact**：单行 40px，主机名 + 状态徽章 + 精简指标（时长 / 尺寸 / 延迟）+ 图标按钮（hover 显示 tooltip；窄屏 <640px 隐藏复制/粘贴/清屏/复制标签等次要按钮以单行显示）；**hidden**：高度 0，终端右上角悬浮小胶囊 `terminal-collapsed-toolbar`：状态点（颜色跟随连接状态，`header-collapsed-status-dot[data-state]`）+ 展开把手（→ compact）+ `⋯` 更多操作菜单（搜索 / 复制 / 粘贴 / 清屏 / 外观 / 紧凑模式 / 完整展开 / 专注模式 / 断开|重连 / 再开标签 / 关闭） | 头部栏内 `btn-toggle-header-inline`（折叠）、`btn-header-mode`（full ↔ compact）；折叠态 `btn-toggle-header`（data-expand-header，展开到 compact）、`btn-collapsed-more`；菜单项 `btn-term-*-collapsed` |
| **底部状态栏** `terminal-status-<tabId>` | 完整一行（高 40px）：连接状态、`user@host:port`、列×行、快捷键提示、选中字符数、心跳保活 `terminal-heartbeat-<tabId>`（带动画绿点 + 计数）、渲染器 | 折叠为 24px 细条：状态点 + 状态文字 + `列×行` + 心跳图标与计数（`terminal-heartbeat-<tabId>` 保留且可见，悬停 tooltip 显示完整心跳详情）；整条 `title` 也可查看完整信息 | `btn-toggle-status-bar`（`ChevronDown` 折叠 / `ChevronUp` 展开，带 aria-label / aria-expanded / tooltip） |
| **左侧主机侧栏**（仅终端视图） | 300px 完整侧栏 | 折叠为 48px 窄条 `sidebar-rail`：展开按钮 `btn-sidebar-rail-expand` + 在线/主机数 `online/total`；终端宽度增加 252px。快捷键 `Alt+B` | `btn-toggle-sidebar`（标签栏内，`PanelLeftClose/PanelLeftOpen`） |
| **专注模式（Zen）** | — | 隐藏 TopBar、视图导航栏、侧栏、标签栏、头部栏、底部状态栏；终端铺满整个窗口（无内边距、无圆角）；右上角悬浮按钮 `btn-exit-focus-mode`「退出专注 Ctrl+Shift+Enter」；**不会抢占终端内 `Esc`**（终端内 Esc 仍发给远端） | `btn-toggle-focus-mode`（标签栏内，`Maximize2`）+ 快捷键 `Ctrl+Shift+Enter`（兼容 Cmd）；`data-legacy-testid="btn-terminal-fullscreen"` 保留兼容 |

- **默认全部展开**：不破坏既有截图与 `scripts/ui-verify.mjs` / `scripts/verify-settings-ui.mjs` 对 `terminal-status-*`、`terminal-heartbeat-*`、头部文字按钮等可见性的断言。旧设置（无 `terminal.layout` 字段）读取时自动回退为默认展开。
- **实时 fit**：折叠/展开/切换模式时，`TerminalPane` 在 0/120/240/320ms 四个时间点 + 现有 `ResizeObserver` 中调用 `fitAndSync()`（`fitAddon.fit()` + 同步远端 cols/rows）；实测一段折叠后终端高度与行列数立即变化（133×24 → 133×29，无裁剪）。
- **过渡动画**：标签栏高度 / 头部栏高度与透明度 / 状态栏高度 / workspace gap 均为 200ms ease-out；`prefers-reduced-motion: reduce` 下由 `globals.css` 全局规则降为 0.01ms 即时切换。折叠态容器 `data-collapsed="true"`，头部栏 `data-mode="full|compact|hidden"`，面板 `data-header-collapsed` / `data-status-collapsed` / `data-focus-mode`，workspace `data-tab-bar-collapsed` / `data-focus-mode`。
- **连接状态始终可见**：头部栏折叠时终端右上角悬浮按钮带状态点颜色（connected 绿 / connecting 琥珀 / error/disconnected 红 / idle 灰），状态变化实时更新；断开/错误时仍显示原有全屏遮罩（`terminal-disconnected` / `terminal-error` + 重连按钮 `btn-term-reconnect-overlay`），遮罩层级高于悬浮胶囊，可直接重连。
- **专注模式不持久化**：刷新后恢复普通布局；三段折叠状态与侧栏折叠状态持久化。

## 2. 快捷键

| 快捷键 | 作用 | 说明 |
| --- | --- | --- |
| `Ctrl+Shift+Enter`（macOS `Cmd+Shift+Enter`） | 进入 / 退出专注模式 | 仅在终端视图且已有终端标签时生效；不抢占终端内 `Esc` 与其它终端按键 |
| `Alt+B` | 折叠 / 展开左侧主机侧栏 | 仅终端视图且非专注模式 |
| `Alt+1..9` / `Ctrl+K` | 切换视图 / 命令面板（既有） | 专注模式下 TopBar/导航隐藏，可用快捷键退出专注后操作 |

所有按钮带 `title` + `aria-label` + Radix Tooltip；快捷键在 tooltip 与设置面板「界面布局」底部均有标注。

## 3. 持久化

- 存储位置：与终端外观相同，`/api/settings` 的 `settings.terminal.layout` 子对象（后端 `internal/api/settings.go` 已支持 `terminal` 一层嵌套合并，**未改动 Go 代码**）：
  ```json
  {
    "terminal": {
      "layout": {
        "tabBarCollapsed": false,
        "headerMode": "full",   // "full" | "compact" | "hidden"
        "statusBarCollapsed": false,
        "sidebarCollapsed": false
      }
    }
  }
  ```
- 前端实现见 `components/terminal/TerminalChrome.ts`：
  - `useSyncExternalStore` 共享状态（`layout`、`focusMode`、`loadState`），React hook `useTerminalLayout()`；
  - 启动时 `ConsoleShell` 调用 `ensureTerminalLayoutLoaded()`：先读 `localStorage["nebula:terminal-layout:v1"]` 兜底，再 `GET /api/settings` 以服务器 `settings.terminal.layout` 为准并规范化（缺失字段用默认值，非法值回退默认）；服务器无 layout 但本地有缓存时回写服务器；
  - 每次修改立即生效 + 写 localStorage 备份 + 300ms 防抖 `PATCH /api/settings`，body 为 `{ terminal: { layout: <完整 layout 对象> } }`（与外观模块的 `{ terminal: <外观对象> }` 顶层 `terminal` 合并互不覆盖，因为后端对 `terminal` 的嵌套对象只做一层合并，而 `layout` 与外观字段是同级键）；
  - 保存失败：本地继续生效，弹出一次 toast「布局已在本地生效，但保存到服务器失败」；
  - `pagehide` 时 `flushTerminalLayoutSave()` 立即落盘。
  - `normalizeLayout` 规则：布尔字段仅接受 boolean，`headerMode` 仅接受 `full` / `compact` / `hidden`，其余回退默认。

## 4. 设置面板「界面布局」分区

`TerminalSettingsPanel` 新增 `terminal-layout-section`（位于「自定义颜色」之后、「行为」之前）：

| 控件 | data-testid | 说明 |
| --- | --- | --- |
| 一键紧凑 | `btn-layout-compact` | 点击设为紧凑预设：`tabBarCollapsed=true`、`headerMode="compact"`、`statusBarCollapsed=true`；生效时按钮高亮显示「紧凑中」并 toast |
| 折叠标签栏开关 | `switch-layout-tab-bar` | 开关，实时生效 |
| 折叠底部状态栏开关 | `switch-layout-status-bar` | 开关，实时生效 |
| 头部栏三档 | `btn-header-mode-full` / `btn-header-mode-compact` / `btn-header-mode-hidden` | 按钮组（`aria-pressed`），tooltip 说明每档效果 |
| 折叠主机侧栏开关 | `switch-layout-sidebar` | 开关，仅终端视图生效 |
| 恢复默认布局 | `btn-layout-reset` | 重置 `layout` 为全部展开/完整并落盘；当前已是默认时禁用 |
| 底部快捷键提示 | — | `Ctrl+Shift+Enter` 专注模式 · `Alt+B` 侧栏 |

- 设置面板底部的「恢复默认」（`btn-terminal-settings-reset`）现在同时调用 `resetTerminalAppearance()` + `resetTerminalLayout()`，恢复默认外观与界面布局并保存，toast 描述同步为「… · 界面全部展开」；既有 `verify-settings-ui.mjs` 断言不受影响。
- 设置面板头部副标题保持原文；新增分区独立编号，不改动其它分区 DOM 结构。

## 5. testid 一览（新增）

- 容器/状态：`terminal-collapsed-toolbar`、`header-collapsed-status-dot`、`sidebar-rail`、`tabbar-tab-count`、`tabbar-collapsed-switcher`、`tabbar-collapsed-item-<sid>`、`terminal-header-<tabId>`（新增，原有 `terminal-status-<tabId>` / `terminal-heartbeat-<tabId>` 保留）。
- 按钮：`btn-toggle-tab-bar`、`btn-toggle-header-inline`（展开态折叠头部）、`btn-toggle-header`（折叠态展开把手，`data-expand-header="true"`）、`btn-collapsed-more`、`btn-header-mode`、`btn-toggle-status-bar`、`btn-toggle-focus-mode`、`btn-exit-focus-mode`、`btn-toggle-sidebar`、`btn-sidebar-rail-expand`、`btn-term-search-collapsed` / `btn-term-copy-collapsed` / `btn-term-paste-collapsed` / `btn-term-clear-collapsed` / `btn-term-disconnect-collapsed` / `btn-term-reconnect-collapsed`。
- 设置：`terminal-layout-section`、`btn-layout-compact`、`btn-layout-reset`、`switch-layout-tab-bar`、`switch-layout-status-bar`、`switch-layout-sidebar`、`btn-header-mode-full|compact|hidden`。
- 既有 testid（`terminal-tab-bar`、`terminal-tab-<sid>`、`btn-new-tab`、`btn-tab-files`、`btn-workspace-appearance`、`btn-term-search/copy/appearance/paste/clear/disconnect/reconnect/close-<tabId>`、`session-duration-<tabId>`、`session-dims-<tabId>`、`terminal-container-<tabId>`、`terminal-shell-<tabId>`、`terminal-status-<tabId>`、`terminal-heartbeat-<tabId>`、`terminal-search-input` 等）全部保留；`data-legacy-testid="btn-terminal-fullscreen"` 指向新的专注模式按钮。

## 6. 文件清单

| 文件 | 变更 | 说明 |
| --- | --- | --- |
| `components/terminal/TerminalChrome.ts` | 新增 | 布局类型/默认值/快捷键常量、`normalizeLayout`、共享 store + `useTerminalLayout`、`ensureTerminalLayoutLoaded` / `updateTerminalLayout` / `toggle*` / `applyCompactLayout` / `resetTerminalLayout` / `setFocusMode`、防抖保存与 localStorage 备份 |
| `components/terminal/TerminalWorkspace.tsx` | 修改 | 标签栏折叠态（紧凑胶囊下拉切换 + 计数徽标 + 小图标按钮）、`btn-toggle-tab-bar` / `btn-toggle-sidebar` / `btn-toggle-focus-mode`、接收 `focusMode` / `sidebarCollapsed` props（替换原 `fullscreen` / `onToggleFullscreen`） |
| `components/terminal/TerminalPane.tsx` | 修改 | 头部栏 full / compact / hidden 三档 + 折叠态悬浮工具栏与更多菜单、底部状态栏折叠细条 + `btn-toggle-status-bar`、专注模式退出按钮、折叠后多点 fit、新增 props `focusMode` |
| `components/layout/ConsoleShell.tsx` | 修改 | 用 `TerminalChrome` store 替换本地 `fullscreen` 状态；`hideChrome = view === "terminal" && focusMode` 同时隐藏 TopBar/侧栏/视图导航并去掉工作区内边距；侧栏折叠窄条 `sidebar-rail`；快捷键 `Ctrl+Shift+Enter`、`Alt+B`；启动加载与 `pagehide` flush |
| `components/settings/TerminalSettingsPanel.tsx` | 修改 | 「界面布局」分区（一键紧凑、标签栏/状态栏/侧栏开关、头部栏三档、恢复默认布局、快捷键提示）；「恢复默认」同时重置布局 |
| `src/styles/globals.css` | 修改 | 折叠态头部栏边框/内边距归零（高度真正为 0）、折叠态悬浮工具栏立即可见、紧凑头部窄屏隐藏次要按钮 |
| `scripts/verify-collapse-ui.mjs` | 新增 | Playwright 真实浏览器验收脚本（17 项断言 + 11 张截图 + console/pageerror/失败请求自动断言 + 清理） |
| `docs/screenshots/collapse/*.png`、`report.json` | 新增 | 验证截图与结果报告 |
| `docs/GO-collapse.md` | 新增 | 本文档 |

> 未改动 `internal/api/settings.go`（已有 `terminal` 嵌套合并即可容纳 `layout`）；未改动 `Sidebar.tsx`（侧栏折叠以窄条替代实现，位于 `ConsoleShell.tsx`）；未改动 `TopBar.tsx`。

## 7. 验证记录

验证环境：Linux，Go（`go build`/`vet`/`test`），Node v24.24.0，Chromium（playwright-core 1.55.0，`~/.cache/ms-playwright/chromium-1187`），本地 sshd（127.0.0.1:22，ubuntu + `~/.ssh/id_ed25519`）。

| 命令 | 结果 | 备注 |
| --- | --- | --- |
| `go build ./...` | PASS | |
| `go vet ./...` | PASS | |
| `go test ./internal/...` | PASS | `internal/api`、`internal/store`、`internal/crypto` 全部通过 |
| `npx tsc --noEmit` | PASS | 0 错误 |
| `npm run build:web` | PASS | Vite 构建 + 同步 46 个文件到 `cmd/nebula/webui_dist/` |
| `node scripts/verify-collapse-ui.mjs` | PASS **17 / 17** | 截图 11 张，console error 0 / pageerror 0 / 失败请求 0 |
| `node scripts/verify-settings-ui.mjs --skip-build` | PASS **18 / 18** | 终端外观设置回归（含新增「恢复默认」同时重置布局），截图 10 张 |
| `node scripts/ui-verify.mjs --skip-build --only=c` | PASS **15 / 15** | 终端阶段既有断言全部通过（连接、echo、ls、心跳保活计数增长、resize、搜索、断开/重连、多标签、快捷命令、Ctrl+K、无横向溢出），截图 17 张 |

> 说明：`verify-settings-ui.mjs` 与 `ui-verify.mjs --only=c` 跑完后会刷新 `docs/screenshots/settings/*` 与 `docs/screenshots/go/C-*.png`（截图内容为本次新界面下的同一流程）；未修改这两个脚本的任何断言——默认展开状态完全兼容既有选择器与可见性要求。

`verify-collapse-ui.mjs` 明细（临时 `DATA_DIR`，端口 3323，结束后清理进程、数据目录与日志）：

1. 默认展开：标签栏 48px / 头部栏 61px（`data-mode=full`）/ 状态栏 40px，`terminal-heartbeat-*` 可见，`btn-toggle-tab-bar`、`btn-toggle-focus-mode`、`btn-toggle-sidebar`、`btn-toggle-header-inline` 均可见；终端 133×24，容器高 551px → `01-expanded.png`。
2. 折叠标签栏：`terminal-tab-bar[data-collapsed=true]` 高度 48px → 32px，整行标签列表隐藏，当前标签胶囊 `tabbar-collapsed-switcher` 可见，计数徽标 `1`；下拉菜单可打开并显示 `tabbar-collapsed-item-<tabId>`，Esc 关闭后页面无遮挡；终端容器 551 → 571px，行列 133×24 → 133×25 → `02-tabbar-collapsed.png`。
3. 折叠头部栏：`terminal-header-*[data-collapsed=true]` 高度 61px → 0，`terminal-collapsed-toolbar` 可见，状态点 `data-state=connected`，`⋯` 菜单中 `btn-term-search-collapsed` / `btn-term-clear-collapsed` / `btn-term-disconnect-collapsed` 可访问；终端容器 571 → 644px → `03-header-collapsed.png`。
4. 悬浮把手展开到紧凑：`data-mode=compact`，头部栏高 40px（完整 61px），搜索/复制/粘贴/清屏/断开图标按钮可见（`btn-term-search/copy/paste/clear/disconnect` 均可见）→ 再折叠回 hidden。
5. 折叠底部状态栏：`terminal-status-*[data-collapsed=true]` 40px → 24px，`terminal-heartbeat-*` 仍在 DOM 且可见、计数 `(n)` 可读；终端容器 644 → 660px → `04-statusbar-collapsed.png`。
6. 三段全部折叠：容器 551 → 660px（+109px），行列 133×24 → 133×29 → `05-all-collapsed.png`。
7. 侧栏折叠：侧栏隐藏、`sidebar-rail` 出现（含 `btn-sidebar-rail-expand`），终端宽度 1108 → 1360px → `05a-sidebar-collapsed.png`。
8. 专注模式：TopBar / 侧栏与窄条 / 标签栏 / 头部栏 / 状态栏全部不可见，`btn-exit-focus-mode` 可见，终端容器高 870 / 视口 900px，174×38，无横向溢出 → `06-focus-mode.png`；点击退出后 TopBar 恢复、侧栏恢复为折叠窄条、三段折叠状态保持。
9. 快捷键 `Ctrl+Shift+Enter` 进入/退出专注模式正常（不抢终端 Esc）；随后展开侧栏，保留三段折叠。
10. 清 localStorage 后刷新：GET 服务器 `terminal.layout = {tabBarCollapsed:true, headerMode:"hidden", statusBarCollapsed:true, sidebarCollapsed:false}`；重开终端后三段折叠从服务器恢复生效 → `07-after-reload.png`。
11. 设置面板「界面布局」：开关/档位回显当前状态；点击「一键紧凑」→ 标签折叠 + 头部紧凑 + 状态栏折叠（`08-settings-layout.png`）；点击「恢复默认布局」→ 全部展开（标签列表/完整头部/心跳均恢复可见），服务器 `layout` 同步重置为默认。
12. 窄屏 390×844：展开态无横向溢出，终端 364×429px（`09-mobile-expanded.png`）；点击折叠三段后终端 364×612px，无横向溢出（`10-mobile-collapsed.png`）。
13. 全程 console error 0、pageerror 0、失败请求 0。

### 截图清单（`docs/screenshots/collapse/`）

| 文件 | 内容 |
| --- | --- |
| `01-expanded.png` | 默认展开（标签栏 / 完整头部 / 底部状态栏） |
| `02-tabbar-collapsed.png` | 标签栏折叠为紧凑胶囊 + 计数徽标 |
| `03-header-collapsed.png` | 头部栏折叠，右上角悬浮状态点 + 展开/更多按钮 |
| `04-statusbar-collapsed.png` | 三段折叠 + 状态栏细条（状态点/尺寸/心跳计数） |
| `05-all-collapsed.png` | 三段全折叠，终端占满主区域 |
| `05a-sidebar-collapsed.png` | 侧栏折叠为窄条，终端横向铺满 |
| `06-focus-mode.png` | 专注模式（仅终端 + 右上角「退出专注 Ctrl+Shift+Enter」） |
| `07-after-reload.png` | 清 localStorage 后刷新，折叠状态从服务器恢复 |
| `08-settings-layout.png` | 设置面板「界面布局」分区（一键紧凑后） |
| `09-mobile-expanded.png` | 窄屏 390×844 展开态 |
| `10-mobile-collapsed.png` | 窄屏 390×844 折叠态（三段折叠 + 悬浮把手） |
| `report.json` | 自动化断言与截图报告 |

## 8. 已知限制 / 取舍

- 头部栏折叠/紧凑为全局默认设置（所有终端标签共享），不按标签单独记忆；任一切换标签后新标签沿用同一布局。
- 专注模式为会话级状态，不写入服务器，刷新后回到普通布局（三段与侧栏折叠状态保留）。
- 紧凑头部栏在 <640px 窄屏隐藏复制/粘贴/清屏/复制标签等次要图标按钮以保证单行；这些操作仍可通过终端快捷键（`Ctrl+Shift+C/V/K`）或折叠态「更多」菜单（先折叠）访问；桌面宽度下全部图标按钮可见。
- 侧栏折叠窄条仅在 `lg`（≥1024px）显示；移动端使用既有抽屉侧栏。
- `terminal-header-<tabId>` 折叠时保留在 DOM（`max-height: 0; opacity: 0; aria-hidden`）以获得平滑高度过渡；内部按钮不可聚焦点击（`pointer-events-none`），折叠态操作由悬浮工具栏提供。
