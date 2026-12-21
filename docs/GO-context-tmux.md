# GO — 右键菜单（主机 / 终端 / 标签）+ tmux 快捷操作

> 依赖：Go 单二进制 + Vite SPA + SQLite（沿用既有架构）；tmux API 通过 SSH 非交互执行，不依赖额外二进制。
> 新增/修改文件见文末；自动化验收：`scripts/verify-context-tmux-ui.mjs`。

## 1. 功能概览

- **通用自定义右键菜单**（`components/common/ContextMenu.tsx`）：玻璃拟态深色、圆角 12px、150ms 淡入缩放、视口边界自动翻转/钳制、Esc/点击外部/滚轮/失焦/resize 关闭、完整键盘导航（↑↓ Home End Enter Space → ← Esc / Tab）、`role="menu"`/`role="menuitem"`/aria、Portal 到 body（z-index 130）、子菜单（hover/点击/→ 展开，←/Esc 逐级关闭并把焦点还给父项）、选中后归还焦点到触发前元素、右键目标元素临时高亮。
  - 编程式 API：`openContextMenu({ x, y, items, testId, ariaLabel, target })` → `{ update(items), close(), isOpen() }`；`<ContextMenuHost />` 在 `ConsoleShell` 挂载一次。
  - 菜单项类型：普通项（icon/label/hint/kbd/danger/disabled/checked/loading/keepOpen/onSelect）、分组标题（`type:"label"`）、分隔线（`type:"separator"`）、子菜单（`submenu` + `submenuTestId`）。
  - 菜单项异步刷新：初始用占位项（如「正在检测 tmux…」），请求返回后 `handle.update(items)` 原地更新；菜单已关闭时 update 自动忽略。
  - 样式关键帧通过组件内注入 `<style id="nebula-context-menu-style">`，不修改 `src/styles/globals.css`。

- **主机右键菜单**（`components/context/HostContextMenu.tsx`）：侧栏主机项 `host-item-<id>`（含移动端抽屉）与 `HostCard`（`host-card-<id>`，通过 `onContextMenu` prop）共用 `useHostContextMenu`。
  - 连接：打开终端（新标签）、打开终端（复用现有活动会话）、复制 SSH 命令（`ssh -p <port> user@host`，toast 提示可追加 `-i ~/.ssh/id_ed25519`）、复制地址 `user@host`、测试连接（loading 态，等待 `POST /api/hosts/{id}/test` 完成）。
  - 工具：打开 SFTP 文件管理、打开软件中心（并选中该主机）、打开批量执行（切换视图并选中主机 + toast 提示勾选）、查看会话记录（切换视图并通过 `initialHostId` 预筛选该主机）。
  - tmux（动态）：见 §3。
  - 管理：编辑主机、删除主机（danger，复用现有 `ConfirmDialog`）。

- **终端右键菜单**（`components/context/TerminalContextMenu.tsx`，由 `TerminalPane` 的 xterm 容器与头部栏 `onContextMenu` 触发，接管 xterm 内部隐藏 textarea 的右键；搜索框输入控件保留原生菜单）：
  - 剪贴板：复制选中（无选区禁用并显示「无选区」，有选区显示 `已选 N 字符`，**不再右键自动复制**）、粘贴（复用 `handlePaste`）、复制全部输出（遍历 `term.buffer.active`，过滤空行，显示行数提示）。
  - 终端：搜索 `Ctrl+Shift+F`、清屏 `Ctrl+Shift+K`、重新连接（仅 disconnected/error 可用）、断开连接（connected/connecting 可用）、滚动到底部。
  - 外观：终端外观设置…、切换主题子菜单（Nebula / Matrix / Dracula / One Dark / Solarized Dark / Tokyo Night / Gruvbox Dark / Light，当前项打勾，直接调用 `updateTerminalAppearance`）。
  - 快捷命令（异步加载 `/api/snippets` 前 5 条；无数据或加载失败时隐藏该分组）：点击发送到当前终端（遵循 `appendEnter`）。
  - 标签：新标签页（主机子菜单）、复制当前标签、关闭标签、关闭其他标签、关闭已断开标签。
  - tmux（动态，紧凑模式：会话列表 + 新建 + 「快捷操作」子菜单）。
  - 原有快捷键 `Ctrl+Shift+C/V/F/K` 保持不变。

- **标签右键菜单**（`terminal-tab-<sid>`，折叠态 `tabbar-collapsed-switcher` 右键等价当前标签）：激活标签、复制会话（新标签）、断开连接、重新连接、复制 SSH 命令、打开文件管理、tmux 分组、关闭标签（danger）、关闭其他标签、关闭已断开标签。

- **tmux 快捷操作与工具栏入口**：
  - 终端头部栏新增按钮 `btn-term-tmux`（full / compact 模式均可见；检测到 tmux 时绿色高亮并显示版本 tooltip），点击打开专用菜单 `tmux-menu`（列出会话、新建、attach、分屏、窗口、detach 等快捷操作）。
  - 头部栏折叠态（hidden）在悬浮工具栏 `btn-collapsed-more` 下拉中提供 `btn-term-tmux-collapsed`「tmux 快捷操作」。
  - 检测缓存：页面会话内按主机缓存（`lib/tmux.ts`，15s 快照用于工具栏高亮）；右键/点开时带 `refresh=1` 实时刷新。终端未连接时不自动探测（避免离线主机产生无谓请求）。
  - 通用快捷操作（发送到当前/目标终端，命令仅来自固定模板 + 校验后的会话名）：水平分屏 `tmux split-window -h`、垂直分屏 `tmux split-window -v`、新窗口 `tmux new-window`、上一/下一窗口、窗口列表、会话列表、重命名窗口（发送 `tmux rename-window ` 不回车等待输入）、脱离 `tmux detach-client`（Ctrl-B d）。
  - 会话条目子菜单：在当前终端附加 `tmux attach -t '<name>'`、新窗口 `tmux new-window -t '<name>'`、水平/垂直分屏、分离、重命名会话…、结束会话 (kill)（确认框 + `POST /api/tmux/kill`）。
  - 未检测到 tmux：灰色提示项 `ctx-tmux-install-hint`「未检测到 tmux · 去软件中心安装」，点击跳转软件中心并选中该主机。
  - 新建会话对话框 `tmux-new-dialog`：会话名（默认 `main`，已存在则 `s1`/`s2`…）、可选初始命令；校验失败中文提示 `tmux-new-error`。已连接终端 → 向终端发送 `tmux new-session -A -s '<name>' ['<cmd>']`；无已连接终端（如侧栏右键）→ `POST /api/tmux/sessions` 后台创建 detached 会话并 toast 提示 `tmux attach -t <name>`。
  - 重命名对话框 `tmux-rename-dialog`：向终端发送 `tmux rename-session -t '<old>' '<new>'`；无已连接终端时在对话框内提示错误。
  - 结束会话确认：`ConfirmDialog` 内嵌 `tmux-kill-dialog`，确认后调用 `POST /api/tmux/kill` 并 toast。

## 2. 菜单结构

### 主机右键菜单（`host-ctx-menu`）
```
连接
  打开终端（新标签）        ctx-host-open-terminal
  打开终端（复用当前会话）   ctx-host-open-terminal-reuse
  复制 SSH 命令             ctx-host-copy-ssh
  复制地址                  ctx-host-copy-address
  测试连接（loading）        ctx-host-test
工具
  打开 SFTP 文件管理        ctx-host-files
  打开软件中心              ctx-host-software
  打开批量执行              ctx-host-batch
  查看会话记录              ctx-host-audit
tmux · 3.2a / 正在检测… / 未安装 / 检测失败   ctx-tmux-section
  [加载中] 正在检测 tmux…   ctx-tmux-loading
  [检测失败] ctx-tmux-error + 重试检测 ctx-tmux-retry
  [未安装] 未检测到 tmux · 去软件中心安装   ctx-tmux-install-hint
  [已安装] 会话 <name> (N 窗口 · 已连接/已分离)  ctx-tmux-session-<name>
             ├─ 在当前终端附加 (attach)        ctx-tmux-attach-<name>
             ├─ 新窗口                        ctx-tmux-session-new-window-<name>
             ├─ 水平分屏 / 垂直分屏            ctx-tmux-session-split-h/v-<name>
             ├─ 分离 (detach)                 ctx-tmux-session-detach-<name>
             ├─ 重命名会话…                   ctx-tmux-rename-<name>
             └─ 结束会话 (kill)               ctx-tmux-kill-<name>
           暂无运行中的 tmux 会话            ctx-tmux-empty
           新建 tmux 会话…                   ctx-tmux-new-session
           快捷操作 ▸                        ctx-tmux-quickops
管理
  编辑主机                  ctx-host-edit
  删除主机                  ctx-host-delete（danger）
```

### 终端右键菜单（`term-ctx-menu`）
```
剪贴板
  复制选中 [已选 N 字符]    ctx-term-copy
  粘贴                     ctx-term-paste
  复制全部输出 [N 行]        ctx-term-copy-buffer
终端
  搜索 Ctrl+Shift+F        ctx-term-search
  清屏 Ctrl+Shift+K        ctx-term-clear
  重新连接                  ctx-term-reconnect（仅断开/失败可用）
  断开连接                  ctx-term-disconnect
  滚动到底部                ctx-term-scroll-bottom
外观
  终端外观设置…             ctx-term-appearance
  切换主题 ▸               ctx-term-theme-menu → ctx-term-theme-<id>（checked）
快捷命令（异步，可能隐藏）
  查看系统信息              ctx-snippet-<id>
标签
  新标签页 ▸ ctx-term-new-tab → ctx-term-newtab-<hostId>
  复制当前标签              ctx-term-duplicate
  关闭标签                  ctx-term-close
  关闭其他标签              ctx-term-close-others
  关闭已断开标签            ctx-term-close-disconnected
tmux（compact）
  ctx-tmux-section / 会话 / 新建 / 快捷操作 ▸ ctx-tmux-quickops
```

### 工具栏 tmux 菜单（`tmux-menu`）
```
tmux 快捷操作 · <host>        tmux-menu-title
tmux · 3.2a                   ctx-tmux-section
  会话 <name> ▸               ctx-tmux-session-<name> / 子菜单 ctx-tmux-session-menu-<name>
  新建 tmux 会话…             ctx-tmux-new-session
快捷操作                      ctx-tmux-quickops-label
  水平分屏                    ctx-tmux-split-h
  垂直分屏                    ctx-tmux-split-v
  新窗口                      ctx-tmux-new-window
  上一窗口                    ctx-tmux-prev-window
  下一窗口                    ctx-tmux-next-window
  窗口列表                    ctx-tmux-list-windows
  会话列表                    ctx-tmux-list-sessions
  重命名窗口…                 ctx-tmux-rename-window
  脱离 tmux (detach)          ctx-tmux-detach
```

### 标签右键菜单（`tab-ctx-menu`）
```
<host> · 已连接               ctx-tab-header
激活标签                      ctx-tab-activate（当前标签禁用）
复制会话（新标签）            ctx-tab-duplicate
断开连接                      ctx-tab-disconnect
重新连接                      ctx-tab-reconnect
复制 SSH 命令                 ctx-tab-copy-ssh
打开文件管理                  ctx-tab-files
tmux（compact）               ctx-tmux-section ...
关闭标签（danger）            ctx-tab-close
关闭其他标签                  ctx-tab-close-others
关闭已断开标签                ctx-tab-close-disconnected
```

### 对话框 / 按钮 testid
| testid | 说明 |
| --- | --- |
| `btn-term-tmux` | 终端头部栏 tmux 按钮（`data-tmux-installed="true"/"false"`） |
| `btn-term-tmux-collapsed` | 头部栏折叠态「更多操作」下拉中的 tmux 入口 |
| `tmux-menu` | 工具栏 tmux 专用菜单根 |
| `tmux-new-dialog` / `input-tmux-name` / `input-tmux-command` / `btn-tmux-create` / `btn-tmux-cancel` / `tmux-new-error` | 新建 tmux 会话对话框 |
| `tmux-rename-dialog` / `input-tmux-rename` / `btn-tmux-rename` / `btn-tmux-rename-cancel` / `tmux-rename-error` | 重命名会话对话框 |
| `tmux-kill-dialog` | 结束会话确认框描述（外层 `confirm-dialog`，确认按钮 `btn-confirm`） |

## 3. tmux 后端 API（`internal/api/tmux.go`，注册于 `internal/api/server.go`）

所有接口返回 JSON；错误统一 `{ "error": "中文信息" }`；SSH 连接失败返回 502 中文错误。

### `GET /api/tmux/session?hostId=<id>[&refresh=1]`（别名 `GET /api/tmux/status`）
一次 SSH 往返执行：

```sh
export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:/usr/bin:/bin:$PATH";
if command -v tmux >/dev/null 2>&1; then
  echo NEBULA_TMUX_INSTALLED;
  tmux -V 2>/dev/null || true;
  tmux list-sessions -F '#{session_name}\t#{session_windows}\t#{session_created}\t#{session_attached}\t#{session_activity}' 2>/dev/null || true;
else echo NEBULA_TMUX_MISSING; fi
```

响应：
```json
{
  "hostId": "host_xxx",
  "installed": true,
  "version": "tmux 3.2a",
  "sessions": [
    { "name": "main", "windows": 2, "attached": 1, "created": 1700000000, "activity": 1700000100 }
  ]
}
```
- 未安装：`{ "hostId": "...", "installed": false, "sessions": [] }`。
- 已安装但无运行中的 server（`list-sessions` 报错）：`installed: true, sessions: []`。
- 解析健壮：仅接受 5 列且 windows 为整数的行；垃圾行忽略；版本取安装标记后的首行非会话输出；`sessions` 永远为数组。
- 3s 短缓存（键为 `DataDir|hostId`，返回副本）；`refresh=1` 绕过缓存；创建/结束会话后主动失效。
- 错误：缺 `hostId` → 400；主机不存在 → 404；SSH/执行失败 → 502。

### `POST /api/tmux/sessions` `{ "hostId": "...", "name": "main", "command"?: "htop" }`
- 校验：`name` 必须匹配 `^[A-Za-z0-9_-]{1,32}$`（否则 400）；`command` 可选，≤512 字符且禁止控制字符/换行（否则 400）。所有参数经 `installer.Quote` 单引号转义。
- 远端执行 `tmux new-session -d -s '<name>' ['<command>'] 2>&1`。
- 成功 200：`{ "ok": true, "name": "main", "sessions": [...] }`，并写审计 `type=session`「创建 tmux 会话「main」」（meta 含 `tmux:true, name, command?`）。
- 已存在 → 409 `{ "error": "tmux 会话「main」已存在" }`。
- 远端未安装 tmux → 400 `{ "error": "远端主机未安装 tmux，请先在软件中心安装" }`。
- 主机不存在 → 404；SSH 失败 → 502。

### `POST /api/tmux/kill` `{ "hostId": "...", "name": "main" }`
- 名称校验同上；执行 `tmux kill-session -t '<name>' 2>&1`。
- 成功 200 `{ "ok": true, "name": "main" }`，审计 `type=session`「结束 tmux 会话「main」」。
- 会话不存在/无 server → 404；未安装 → 400；主机不存在 → 404；SSH 失败 → 502。

### 前端 `lib/tmux.ts`
- 类型 `TmuxSessionInfo` / `TmuxStatus` / `TmuxCreateResult` / `TmuxKillResult`。
- `isValidTmuxSessionName`（与后端同正则）、`validateTmuxCommand`、`shellQuote`。
- `TMUX_COMMANDS` 固定模板（仅接受通过白名单校验的会话名，输出前单引号转义）：`attach`, `newSessionAttach`, `newSession`, `newSessionDetached`, `splitH`, `splitV`, `newWindow`, `newWindowFor`, `nextWindow`, `previousWindow`, `listSessions`, `listWindows`, `detach`, `renameWindow`, `renameWindowTo`, `renameSession`, `selectWindow`, `killSession`。
- `fetchTmuxStatus` / `createTmuxSession` / `killTmuxSession`（fetch 封装，错误信息为中文）。
- 页面会话内缓存：`getCachedTmuxStatus` / `peekCachedTmuxStatus` / `setCachedTmuxStatus` / `invalidateTmuxStatus` / `subscribeTmuxStatus`。

### 安全
- 会话名白名单正则 + 长度 1–32（前后端双重校验）；初始命令限制长度并拒绝控制字符；所有插入 shell 的参数使用单引号转义（`'\''`）。
- 发送到终端的 tmux 命令只来自 `TMUX_COMMANDS` 固定模板 + 校验后的会话名/命令。
- 未提供通用远程执行接口。

## 4. 验证结果

环境：Ubuntu，本机 `tmux 3.2a`，SSH 测试主机 `ubuntu@127.0.0.1:22`（`~/.ssh/id_ed25519`）。

### 构建 / 单测
| 命令 | 结果 |
| --- | --- |
| `go build ./...` | ✅ 通过 |
| `go vet ./...` | ✅ 通过 |
| `go test ./internal/...` | ✅ 全部通过（含新增 `internal/api/tmux_test.go`：会话名校验、命令校验、Quote 转义、tmux 输出解析（未安装/已安装无 server/多会话/垃圾行）、检测命令模板、HTTP 参数校验 400/404、缓存克隆与失效） |
| `npx tsc --noEmit` | ✅ 通过 |
| `npm run build:web` | ✅ 通过 |

### 后端 API 冒烟（临时服务端口 3187 + `/tmp/nebula-tmux-data`）
| 步骤 | 结果 |
| --- | --- |
| `GET /api/tmux/session?hostId=<id>&refresh=1` | `{"installed":true,"version":"tmux 3.2a","sessions":[]}` |
| `POST /api/tmux/sessions {name:"nebula-test1", command:"sleep 600"}` | 200 `{"ok":true,"name":"nebula-test1","sessions":[{"name":"nebula-test1","windows":1,"attached":0,...}]}` |
| 再查 `GET /api/tmux/session` | sessions 中出现 `nebula-test1` |
| 重复创建 `nebula-test1` | 409 `tmux 会话「nebula-test1」已存在` |
| 非法名称 `bad name;rm` | 400 `会话名称无效：仅允许字母、数字、下划线和连字符，长度 1–32` |
| 不存在 host `nope` | 404 `主机不存在，请刷新主机列表后重试` |
| `POST /api/tmux/kill {name:"nebula-test1"}` | 200 `{"ok":true,"name":"nebula-test1"}`；再查 sessions 为空；`tmux list-sessions` 显示无 server |
| 审计 | `session`「创建 tmux 会话「nebula-test1」」/「结束 tmux 会话「nebula-test1」」 |

### Playwright UI 验证 `node scripts/verify-context-tmux-ui.mjs`
**PASS 28 / FAIL 0**，截图 11 张；console error 0 / pageerror 0 / 失败请求 0；结束后清理测试 tmux 会话与临时数据。

| # | 场景 | 结果 | 截图 |
| --- | --- | --- | --- |
| 1 | 侧栏主机项右键 → 主机菜单（连接/工具/管理/tmux，阻止原生菜单，首项聚焦，视口内） | ✓ 菜单 205×508 | `docs/screenshots/context-tmux/01-host-context-menu.png` |
| 2 | tmux 异步检测完成：`tmux · 3.2a` + 预创建会话 `nebula-host1`（1 窗口 · 已分离）+ 新建 | ✓ | `02-host-context-tmux.png` |
| 3 | 会话子菜单（attach/重命名/结束）hover 展开、视口内、Esc 逐级关闭并归还焦点 | ✓ 焦点回到主机项内元素 | — |
| 4 | 主机菜单「复制 SSH 命令」→ 剪贴板 `ssh -p 22 ubuntu@127.0.0.1` | ✓ | — |
| 5 | 主机菜单「打开终端（新标签）」→ 新建标签并连接就绪 | ✓ | — |
| 6 | 终端区域右键 → 终端菜单（剪贴板/终端/外观/快捷命令/标签/tmux），显示 `已选 19 字符`，重连项禁用，菜单 284×824 在视口内 | ✓ | `03-terminal-context-menu.png` |
| 7 | 「复制选中」→ 剪贴板为选中文本 | ✓ | — |
| 8 | 无选区右键：复制选中禁用显示「无选区」，不改写剪贴板（不再自动复制） | ✓ | — |
| 9 | 「复制全部输出」：提取缓冲区文本、过滤空行 | ✓ 25 行含测试输出 | — |
| 10 | 快捷主题子菜单 matrix → nebula，子菜单不越界 | ✓ | — |
| 11 | 键盘导航：ArrowDown / End / Esc 关闭 | ✓ | — |
| 12 | 终端右键「新建 tmux 会话…」对话框：非法名称拦截，合法名称 `nebula-ui-1` | ✓ | `04-tmux-new-session-dialog.png` |
| 13 | 创建：向终端发送 `tmux new-session -A -s 'nebula-ui-1'`，tmux 会话创建且 attached=1 | ✓ | — |
| 14 | 工具栏 `btn-term-tmux` 高亮（`data-tmux-installed=true`）→ `tmux-menu` 列出会话/新建/分屏/窗口/detach；会话子菜单展开 | ✓ 241×516 | `05-tmux-menu-with-sessions.png` |
| 15 | 水平分屏 `ctx-tmux-split-h` → `tmux split-window -h`，pane 数 1→2 | ✓ | `06-tmux-split.png` |
| 16 | 新窗口 `ctx-tmux-new-window` + 下一窗口 `ctx-tmux-next-window`，窗口数 1→2 且活动窗口切换 | ✓ | `07-tmux-window.png` |
| 17 | detach `ctx-tmux-detach` → 会话保留 attached=0，终端回到 shell 可执行命令 | ✓ | `08-tmux-detached.png` |
| 18 | 终端右键「新标签页」子菜单 → 新建第二个标签 | ✓ 标签数 2 | — |
| 19 | 标签右键菜单（激活/复制/断开/重连/复制 SSH/文件管理/tmux/关闭），tmux 会话可见 | ✓ 231×478 | `09-tab-context-menu.png` |
| 20 | 标签菜单：复制 SSH 命令；关闭其他标签 | ✓ 标签 2→1 | — |
| 21 | mock `GET /api/tmux/session` 返回 `installed:false` → 显示「未检测到 tmux · 去软件中心安装」引导项 | ✓ | `10-tmux-not-installed.png` |
| 22 | 点击引导项 → 跳转软件中心并选中该主机 | ✓ `data-view=software` | — |
| 23 | 主机菜单：会话子菜单「结束会话」→ 确认框 → `POST /api/tmux/kill` → 会话消失 | ✓ | — |
| 24 | 窄屏 390×844 移动端抽屉主机项右键（右下角触发）→ 菜单翻转/钳制在视口内 | ✓ 223×569 @ (69,32) | `11-mobile-context-menu.png` |

> 说明：`10-tmux-not-installed.png` 通过页面内 mock `fetch`（仅 `/api/tmux/session` 返回 `installed:false`）展示未安装引导 UI；本机已安装 tmux，真实"未安装"分支由单测 `TestParseTmuxStatusOutputMissing` / `TestTmuxHandlersValidation` 与 mock UI 共同覆盖（测试后恢复原生 fetch，无失败请求）。

### 回归
| 脚本 | 结果 |
| --- | --- |
| `node scripts/verify-collapse-ui.mjs` | ✅ PASS 17 / FAIL 0（折叠/紧凑/隐藏头部栏、状态栏折叠、专注模式、侧栏窄条全部保留） |
| `node scripts/verify-settings-ui.mjs` | ✅ PASS 18 / FAIL 0 |
| `node scripts/ui-verify.mjs --only=c`（终端阶段） | ✅ 通过 15 / 失败 0（含搜索、断开/重连、多标签、快捷命令、命令面板） |

## 5. 已知限制

- 未安装 tmux 的“真实远端”场景未在 UI 中自然构造（本机已装 tmux），采用 mock fetch 截图 + 后端单测覆盖；引导项跳转软件中心并选中主机，不直接触发一键安装流（复用软件中心安装入口）。
- 「打开批量执行」仅跳转视图并提示勾选该主机（未改动 `BatchPanel` 的选中态接口）；「查看会话记录」通过新增的 `AuditLog.initialHostId` prop 实现预筛选。
- 「重命名 tmux 会话」通过当前已连接终端发送 `tmux rename-session` 实现（无已连接终端时在对话框内提示需先连接终端；后台重命名未提供独立 API）。
- 折叠态标签栏（`tabbar-collapsed-switcher`）右键等价于当前活动标签的标签菜单；折叠态下拉中的非活动标签项不支持右键（展开标签栏后可右键任意标签）。
- 移动端长按不触发右键菜单（未实现长按手势，非必须项）。
- 右键目标元素高亮采用注入样式类 `.nebula-ctx-target`（不修改 `globals.css`）。
- 与并发 worker 的协作：右侧菜单仅做最小接入，保留 C3 的头部栏 full/compact/hidden、状态栏折叠、专注模式与 `Sidebar` 折叠逻辑；未触碰软件中心面板、插件面板等其它 worker 区域。

## 6. 文件清单

新增：
- `components/common/ContextMenu.tsx`
- `components/context/HostContextMenu.tsx`
- `components/context/TerminalContextMenu.tsx`
- `components/context/TmuxQuickActions.tsx`
- `components/context/helpers.ts`
- `lib/tmux.ts`
- `internal/api/tmux.go`
- `internal/api/tmux_test.go`
- `scripts/verify-context-tmux-ui.mjs`
- `docs/GO-context-tmux.md`
- `docs/screenshots/context-tmux/*.png` + `report.json`

修改：
- `components/layout/Sidebar.tsx`（`onHostContextMenu` prop + 主机项 `onContextMenu`）
- `components/hosts/HostCard.tsx`（`onContextMenu` prop + 卡片 `onContextMenu`）
- `components/terminal/TerminalWorkspace.tsx`（`menuActions` prop、`TerminalMenuProvider`、标签右键菜单）
- `components/terminal/TerminalPane.tsx`（终端/头部栏右键菜单、`btn-term-tmux`、折叠态 tmux 入口、移除旧原生右键复制逻辑）
- `components/layout/ConsoleShell.tsx`（`ContextMenuHost` / `TmuxDialogHost`、主机与终端菜单动作、批量关闭标签、`sendToConnectedTerminal` / `runForHost` / `sendCommandWhenReady`、`auditHostId`）
- `components/panels/audit/AuditLog.tsx`（新增 `initialHostId` prop，用于主机右键「查看会话记录」预筛选）
- `internal/api/server.go`（注册 4 条 tmux 路由）
