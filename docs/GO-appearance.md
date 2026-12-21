# 终端外观设置（字体 / 字号 / 行高 / 光标 / 配色主题 / 自定义颜色）

> 对应 owner 需求：**「能支持设置终端的字体和样式么？」**
> 交付：前端共享外观模块 + 右侧滑出设置面板 + 所有已打开终端标签实时生效 + Go `/api/settings` 持久化到 SQLite + 真实浏览器 / API 验证脚本。

## 1. 功能概览

| 设置项 | 控件 / data-testid | 取值范围 / 选项 | 默认值 | 生效方式 |
| --- | --- | --- | --- | --- |
| 配色主题 `theme` | 卡片网格 `theme-card-<id>` | `nebula` `matrix` `dracula` `one-dark` `solarized-dark` `tokyo-night` `gruvbox-dark` `light` + `custom` | `nebula` | 实时：`term.options.theme` + 终端容器背景/描边/顶部小字同步跟随 |
| 字体 `fontFamily` | 下拉 `select-terminal-font`，自定义输入 `input-terminal-custom-font` | `jetbrains-mono`（默认，内置）、`geist-mono`（内置）、`fira-code`、`cascadia-code`、`consolas`、`menlo`、`system-mono`、`custom` | `jetbrains-mono` | 实时：`term.options.fontFamily`（自动追加等宽回退栈），并重新 `fit()` |
| 字号 `fontSize` | 滑块 `input-terminal-font-size` + 数值显示；快捷键终端内 `Ctrl+=` / `Ctrl+-` / `Ctrl+0`（兼容 Cmd 与数字小键盘） | 12–28 px，步进 1 | `14` | 实时 + 重新 `fit()` 并同步远端 cols/rows |
| 行高 `lineHeight` | 滑块 `input-terminal-line-height` | 1.0–1.6，步进 0.05 | `1.25` | 实时 + 重新 `fit()` |
| 字重 `fontWeight` | 下拉 `select-terminal-font-weight` | `normal` / `500` / `600` / `bold` / `900` | `normal` | 实时 |
| 字间距 `letterSpacing` | 滑块 `input-terminal-letter-spacing` | 0–2 px，步进 0.1 | `0` | 实时 + 重新 `fit()` |
| 光标样式 `cursorStyle` | 按钮组 `btn-cursor-block` / `btn-cursor-underline` / `btn-cursor-bar` | `block` / `underline` / `bar` | `bar` | 实时 |
| 光标闪烁 `cursorBlink` | Switch `switch-cursor-blink` | 开 / 关 | 开 | 实时 |
| 自定义颜色 `customColors` | 折叠区 `btn-toggle-custom-colors`：`color-terminal-bg` / `color-terminal-fg` / `color-terminal-cursor` / `color-terminal-selection` + 十六进制输入 `hex-terminal-*`；重置按钮 `btn-reset-custom-colors` | `#rrggbb` | nebula 配色（`#050914` / `#dbe7f7` / `#22d3ee` / `#22d3ee`） | 修改任意颜色自动切到 `custom` 主题；保留当前所选预设的 16 色 ANSI 调色板 |
| 回滚行数 `scrollback` | 滑块 `input-terminal-scrollback` | 1000–20000，步进 500 | `5000` | 实时：`term.options.scrollback` |

- 所有更改通过 `useSyncExternalStore` 共享状态广播给**每一个已挂载的 `TerminalPane`**（包括处于隐藏标签页、保持 WebSocket 连接的 xterm 实例），直接写入 `term.options.*` 并 `fitAddon.fit()`，无需刷新或重连；新开标签在初始化 xterm 时读取当前设置。
- 终端容器 `.terminal-shell` 的背景、描边、发光与顶部 `user@host` 小字颜色跟随当前主题的 `background` / `cursor` / `foreground`（浅色主题使用深色文字对比色），避免默认深色外壳与浅色终端不协调。
- 设置面板打开时后台终端实时变化；面板底部显示「已保存 / 正在保存… / 保存到服务器失败（已在本地生效）」状态；恢复默认与重置成功均有 toast 提示。

## 2. 界面入口与无障碍

- 终端会话工具栏（`btn-term-copy` 右侧）：`btn-term-appearance`（Palette 图标，`title="终端外观设置"`、`aria-label="终端外观设置"`）。
- 终端工作区标签栏右侧：`btn-workspace-appearance`；空状态引导中：`btn-empty-terminal-settings`。
- 全局顶栏（TopBar 右侧、命令面板按钮旁）：`btn-open-terminal-settings`（`aria-label="终端外观设置"`），未打开终端标签时也可调整。
- 设置面板：右滑 Sheet（`terminal-settings-panel`，桌面宽 400px、移动端 100vw 自适应，玻璃拟态深色），基于 Radix Dialog：`Esc` 关闭、焦点自动进入面板、关闭后恢复焦点；底色遮罩较淡（`bg-[#02040a]/35`）以便预览后台终端变化。
- 底部按钮：`btn-terminal-settings-reset`（恢复默认：nebula · JetBrains Mono · 14px · 行高 1.25 · 竖线光标闪烁 · 5000 行）与 `btn-terminal-settings-close`（关闭）。
- 折叠区按钮带 `aria-expanded` / `aria-controls`；主题卡片、光标按钮带 `aria-pressed` / `data-active`；滑块带 `aria-label` / `aria-valuetext`；开关带 `aria-label`。

## 3. 后端 API

路由注册于 `internal/api/server.go` 的 `routes()`：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/settings` | 返回 `{ "settings": {...} }`；保留 `GetSettings()` 的默认键 `recordingEnabled`（尊重 `SESSION_RECORDING=false`） |
| `PATCH` / `PUT` | `/api/settings` | 请求体为 JSON 对象（≤ 16KB，超过返回 413）。顶层键覆盖合并；若 patch 与现有值均为对象（如 `terminal`），做一层嵌套合并，局部更新不会丢失同级字段。持久化到 SQLite `settings` 表（`key → JSON value`），返回 `{ "settings": {...} }` |

- 请求体校验：空 body / 非法 JSON / 非对象（数组、`null`）/ 尾随多个 JSON → `400 {"error":"中文提示"}`；设置键为空字符串 → `400`；超过 16KB → `413 {"error":"请求体过大，设置内容不能超过 16KB"}`。
- 存储：复用 `internal/store/snippets.go` 中已有的 `GetSettings()` / `UpdateSettings()`（未新增 store 文件，仅在 handler 内用 `DB.Lock()/Unlock()` 串行化读改写）。
- 不影响 `/api/health`、未知 `/api/*` 的 JSON 404 等既有行为（已有单测覆盖）。

## 4. 前端持久化

实现见 `components/terminal/TerminalAppearance.ts`：

1. `ConsoleShell` 挂载时调用 `ensureTerminalAppearanceLoaded()`：先用 `localStorage["nebula:terminal-appearance:v1"]` 兜底渲染，再请求 `GET /api/settings`；服务器存在 `settings.terminal` 时以其为准（规范化后写回 localStorage）；请求失败则保留本地缓存或默认值，不阻断界面。
2. 任意修改立即更新共享状态并写入 localStorage 备份，同时 300ms 防抖 `PATCH /api/settings`，body 为 `{ terminal: <完整外观对象> }`。
3. HTTP 保存失败：本地继续生效，面板底部状态变为琥珀色「保存到服务器失败（已在本地生效）」，并弹出一次 toast「设置已在本地生效，但保存到服务器失败」。
4. 页面 `pagehide` 时立即 flush 待保存的修改。

## 5. 文件清单

| 文件 | 变更 | 说明 |
| --- | --- | --- |
| `components/terminal/TerminalAppearance.ts` | 新增 | 类型、默认值、8 套完整 `ITheme` 主题预设 + 自定义、字体预设与回退栈、`normalizeAppearance` / `resolveTerminalTheme` / `applyAppearanceToTerminal`、共享 store、加载与防抖保存、`zoomTerminalFont`、`openTerminalSettings` 事件 |
| `components/settings/TerminalSettingsPanel.tsx` | 新增 | 右侧滑出设置面板（主题预览卡片网格、字体/字号/行高/字重/字间距、光标三选一 + 闪烁开关、自定义颜色折叠区、scrollback、底部状态与恢复默认/关闭） |
| `components/terminal/TerminalPane.tsx` | 修改 | 初始化读取当前外观；外观变化实时应用到 xterm 并 `fit()`；`Ctrl+= / Ctrl+- / Ctrl+0` 字号快捷键；`btn-term-appearance` 按钮；`.terminal-shell` 背景/描边跟随主题 |
| `components/terminal/TerminalWorkspace.tsx` | 修改 | 标签栏 `btn-workspace-appearance`、空状态 `btn-empty-terminal-settings` |
| `components/layout/TopBar.tsx` | 修改 | 顶栏全局入口 `btn-open-terminal-settings`（新增可选 prop `onOpenTerminalSettings`） |
| `components/layout/ConsoleShell.tsx` | 修改 | 启动加载/全局事件监听/卸载前 flush；挂载 `TerminalSettingsPanel`；`shell-root` 上输出 `data-terminal-theme` / `data-terminal-font-size` |
| `internal/api/settings.go` | 新增 | `handleGetSettings` / `handleUpdateSettings`（16KB 限制、JSON 校验、一层嵌套合并） |
| `internal/api/server.go` | 修改（2 组路由） | 注册 `GET /api/settings`、`PATCH /api/settings`、`PUT /api/settings` |
| `internal/api/settings_test.go` | 新增 | 默认值、PATCH/PUT/局部合并、持久化、错误请求（400/413）、不影响 health 的单测 |
| `scripts/verify-settings.mjs` | 新增 | API + 重启持久化验证脚本（PASS/FAIL 输出） |
| `scripts/verify-settings-ui.mjs` | 新增 | Playwright 真实浏览器验收脚本（10 张截图 + 18 项断言 + console/pageerror/失败请求自动断言） |
| `docs/screenshots/settings/*.png`、`report.json` | 新增 | UI 验证截图与结果报告 |
| `docs/GO-appearance.md` | 新增 | 本文档 |

> 未改动 `src/styles/globals.css`（主题通过内联样式覆盖 `.terminal-shell` / `.terminal-host` 背景）；未新增 store 文件（复用 `GetSettings` / `UpdateSettings`）。

## 6. 验证记录

验证环境：Linux，Go（`go version` 输出见下），Node v24.24.0，Chromium（playwright-core 1.55.0，`~/.cache/ms-playwright/chromium-1187`），本地 sshd（127.0.0.1:22，ubuntu + `~/.ssh/id_ed25519`）。

| 命令 | 结果 | 备注 |
| --- | --- | --- |
| `go build ./...` | PASS | |
| `go vet ./...` | PASS | |
| `go test ./internal/...` | PASS | `internal/api`、`internal/store`、`internal/crypto` 全部通过（含新增 `settings_test.go` 4 个用例） |
| `npx tsc --noEmit` | PASS | 0 错误 |
| `npm run build:web` | PASS | Vite 构建 + 同步 47 个文件到 `cmd/nebula/webui_dist/` |
| `node scripts/verify-settings.mjs` | PASS **8 / 8** | 见下表 |
| `node scripts/verify-settings-ui.mjs` | PASS **18 / 18** | 截图 10 张，console error 0 / pageerror 0 / 失败请求 0 |
| `node scripts/ui-verify.mjs --only=c` | 见最终报告 | 回归终端既有阶段（连接、echo、搜索、重连、多标签、快捷命令、Ctrl+K） |

`verify-settings.mjs` 明细（`go build -o /tmp/nebula-set ./cmd/nebula`，`DATA_DIR=/tmp/nebula-set-data`，`PORT=3191`，独立 cwd）：

1. GET `/api/settings` 默认 `{"recordingEnabled":true}`。
2. PATCH `{terminal:{fontSize:18,theme:"matrix"}}` → 响应与 GET 均读回 `{fontSize:18,theme:"matrix"}`，`recordingEnabled` 保持 `true`。
3. 局部 PATCH `{terminal:{cursorStyle:"block"}}` → 合并为 `{cursorStyle:"block",fontSize:18,theme:"matrix"}`。
4. PUT `{terminal:{fontSize:20,cursorBlink:false}}` → 同义，保留其余字段。
5. 顶层键 `recordingEnabled=false`、`uiHint` 可写入。
6. 错误请求：空 body 400、非法 JSON 400、数组 400、>16KB 413，均返回中文 `error`。
7. `/api/health` 仍 200 `ok:true`；`/api/settings/unknown` 仍 JSON 404。
8. 停止服务后以同一 `DATA_DIR` 重启，GET 仍返回 `{cursorBlink:false,cursorStyle:"block",fontSize:20,theme:"matrix"}` 与 `recordingEnabled:false`（SQLite 持久化）。

`verify-settings-ui.mjs` 明细（临时 `DATA_DIR`，端口 3319，测试结束后清理进程与数据目录）：

1. 顶栏 `btn-open-terminal-settings` 可见，`aria-label`/`title` 正确。
2. 通过 API 创建 127.0.0.1 测试主机（ubuntu + `~/.ssh/id_ed25519`），打开终端并输出彩色文本 `printf '\033[32m绿色…'` 与 `ls --color=always`。
3. 点击 `btn-term-appearance` 打开面板；断言分区（配色主题/字体/字号/行高/光标/自定义颜色）与全部 data-testid；默认选中 `theme-card-nebula` → `01-panel-open.png`。
4. 切 `matrix`：容器背景 `rgb(5, 9, 20)` → `rgb(2, 10, 4)`，xterm `theme.background=#020a04` → `02-theme-matrix.png`；切 `light`：容器背景 `rgb(247, 248, 250)`，xterm `#f7f8fa` → `02b-theme-light.png`。
5. 字号 14→20：`term.options.fontSize` 14→20，字符网格 screenH 528→512、rows 24→16（实时重新 fit）→ `03-font-size-20.png`。
6. 字体改 `fira-code`：`term.options.fontFamily` 含 `Fira Code`，面板预览字体同步 → `04-font-changed.png`。
7. 光标 `block` + 关闭闪烁：`cursorStyle=block`、`cursorBlink=false` → `05-cursor.png`。
8. 自定义背景 `#102030`：自动切到 `custom` 主题，容器背景 `rgb(16, 32, 48)`，xterm `#102030` → `06-custom-color.png`。
9. 关闭面板后 GET `/api/settings` 断言服务器已保存 `theme=custom fontSize=20 font=fira-code cursor=block/false bg=#102030`。
10. 清除 localStorage → 刷新 → 重新打开终端：从服务器读回并应用全部设置，面板回显一致 → `07-after-reload.png`。
11. 终端内 `Ctrl+=` → 21、`Ctrl+-` → 20、`Ctrl+0` → 14，且 14 已保存到服务器。
12. 恢复默认：回到 `nebula` / 14px / `bar` / blink=true / JetBrains Mono / 行高 1.25 / `#050914`，服务器同步重置 → `08-reset.png`。
13. `Esc` 关闭面板；顶栏按钮重新打开，焦点进入面板。
14. 窄屏 390×844：面板 390×844 完整贴合视口，无横向溢出，内容区可纵向滚动 → `09-mobile.png`。
15. 全程 console error 0、pageerror 0、失败请求 0。

### 截图清单（`docs/screenshots/settings/`）

| 文件 | 内容 |
| --- | --- |
| `01-panel-open.png` | 首开面板（默认 nebula 主题、JetBrains Mono 14px） |
| `02-theme-matrix.png` | 切换 matrix 主题（绿黑终端） |
| `02b-theme-light.png` | 切换 light 浅色主题 |
| `03-font-size-20.png` | 字号 20px（终端实时放大） |
| `04-font-changed.png` | 字体切换为 Fira Code（回退栈生效） |
| `05-cursor.png` | 光标样式 block + 闪烁关闭 |
| `06-custom-color.png` | 自定义背景 `#102030`（custom 主题） |
| `07-after-reload.png` | 清缓存刷新后从服务器读回设置 |
| `08-reset.png` | 恢复默认（nebula / 14px / bar / blink） |
| `09-mobile.png` | 窄屏 390×844 面板 |
| `report.json` | 自动化断言与截图报告 |

## 7. 已知限制

- 字体预置中的 `Fira Code` / `Cascadia Code` / `Consolas` / `Menlo` 依赖本机已安装字体，未安装时按字体栈自动回退到内置 `JetBrains Mono Variable` / 系统等宽字体（面板提示已说明）。仅 `JetBrains Mono Variable` 与 `Geist Mono Variable` 通过 `@fontsource-variable` 内置打包。
- `custom` 主题只覆盖 background / foreground / cursor / selection 四个颜色，16 色 ANSI 调色板沿用切换前选中的主题（默认 nebula）。
- `scrollback` 修改即时写入 `term.options.scrollback`；已超出新上限的历史行由 xterm 在后续写入时裁剪，不会立即删除已缓存行。
