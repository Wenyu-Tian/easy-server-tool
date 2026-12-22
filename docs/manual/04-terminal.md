# 04 交互式终端

终端基于 xterm.js（WebGL 渲染，失败自动回退 Canvas），通过 `/ws/terminal` 连接目标主机的 SSH PTY。

## 1. 打开会话

- 在侧栏主机卡片点击「连接」或主机名称，切换到「终端」视图（`Alt+3`）。
- 尚未选择主机时显示空状态，引导选择主机。

![终端空状态](../screenshots/go/C-01-terminal-empty.png)
![终端已连接](../screenshots/go/C-02-terminal-connected.png)

连接成功后状态栏显示：连接状态圆点、`user@host:port`、终端列×行、WebSocket 延迟、会话时长、心跳计数、渲染器类型。

## 2. 基本操作

- 直接键入命令，支持粘贴（`Ctrl+Shift+V` / 右键粘贴）。
- 标签栏「+」新建会话标签；每个标签独立会话，切换标签时终端保持常驻不重连。
- 右键终端区域打开上下文菜单：复制、粘贴、清屏、搜索、断开/重连、tmux 快捷操作、交给 Bot 等。
- 标签右键菜单：关闭当前/其他/全部标签、重命名等。

![执行命令](../screenshots/go/C-03-terminal-echo-hello.png)
![ls -la 输出](../screenshots/go/C-04-terminal-ls-la.png)
![新建标签菜单](../screenshots/go/C-10-terminal-new-tab-menu.png)
![多标签](../screenshots/go/C-11-terminal-multi-tab.png)
![多标签最终态](../screenshots/go/C-17-terminal-multitab-final.png)
![标签右键菜单](../screenshots/context-tmux/09-tab-context-menu.png)
![终端右键菜单](../screenshots/context-tmux/03-terminal-context-menu.png)

## 3. 心跳保活

终端内置四层保活：SSH keepalive、Shell NUL 心跳、WebSocket Ping-Pong、空闲超时检测，长时间不操作也不会被服务器断开。状态栏可看到心跳计数持续增长。

![心跳保活计数](../screenshots/go/C-05-terminal-heartbeat.png)

## 4. 搜索、断开与重连

- `Ctrl+Shift+F` 或右键「搜索」打开终端内搜索框，支持上一个/下一个/大小写/正则。
- 网络断开时标签状态点变红并提示「已断开」，点击「重连」或刷新后自动重连恢复原会话。
- 窗口大小变化时终端自动 fit（列×行随之更新）。

![终端搜索](../screenshots/go/C-07-terminal-search.png)
![窗口调整大小后](../screenshots/go/C-06-terminal-resized-1200.png)
![连接断开提示](../screenshots/go/C-08-terminal-disconnected.png)
![重连成功](../screenshots/go/C-09-terminal-reconnected.png)

## 5. 字体与样式（终端外观设置）

顶栏调色板按钮打开右侧滑出面板「终端外观设置」：

- 主题预设（Nebula 霓虹 / Matrix / 浅色 / 自定义背景色）
- 字号（滑块 + `Ctrl+=` / `Ctrl+-` / `Ctrl+0`）
- 字体族、光标样式与闪烁、行高
- 设置即时生效并保存到服务端 `settings.terminal`，刷新/重启后保持；可一键恢复默认。

![终端外观设置面板](../screenshots/settings/01-panel-open.png)
![主题矩阵](../screenshots/settings/02-theme-matrix.png)
![浅色主题](../screenshots/settings/02b-theme-light.png)
![字号 20](../screenshots/settings/03-font-size-20.png)
![字号变化生效](../screenshots/settings/04-font-changed.png)
![光标样式](../screenshots/settings/05-cursor.png)
![自定义背景色](../screenshots/settings/06-custom-color.png)
![刷新后保持](../screenshots/settings/07-after-reload.png)
![恢复默认](../screenshots/settings/08-reset.png)
![移动端外观设置](../screenshots/settings/09-mobile.png)

## 6. 折叠界面与专注模式

终端视图占空间较大的行可分别折叠：

- 底部状态栏、顶部会话信息栏、标签栏、主机侧栏都可以单独收起；全部收起后只留终端输出。
- 专注模式（`Ctrl+Shift+Enter`）隐藏顶栏、标签栏与侧栏。
- 布局状态写入 `settings.terminal.layout`，刷新后保持；可在「外观设置 → 界面布局」中设置。
- 折叠/展开后终端自动重新 fit，不出现错位。

![完整布局](../screenshots/collapse/01-expanded.png)
![折叠标签栏](../screenshots/collapse/02-tabbar-collapsed.png)
![折叠会话信息栏](../screenshots/collapse/03-header-collapsed.png)
![折叠状态栏](../screenshots/collapse/04-statusbar-collapsed.png)
![全部折叠](../screenshots/collapse/05-all-collapsed.png)
![折叠侧栏为窄条](../screenshots/collapse/05a-sidebar-collapsed.png)
![专注模式](../screenshots/collapse/06-focus-mode.png)
![刷新后保持布局](../screenshots/collapse/07-after-reload.png)
![布局设置分区](../screenshots/collapse/08-settings-layout.png)
![移动端展开](../screenshots/collapse/09-mobile-expanded.png)
![移动端折叠](../screenshots/collapse/10-mobile-collapsed.png)

## 7. 右键菜单与 tmux 快捷操作

主机卡片、终端区域、终端标签都支持自定义右键菜单（替代浏览器默认菜单）：

- **主机右键菜单**：打开终端、文件管理、测试连接、编辑、复制地址、tmux 操作、删除等。
- **终端右键菜单**：复制 / 粘贴 / 清屏 / 搜索 / 重连 / 发送快捷命令 / tmux 子菜单。
- **tmux 快捷操作**（需远端已安装 tmux，否则提示未安装）：
  - 新建会话、列出会话并切换
  - 新建窗口、水平/垂直分屏
  - 分离会话（detach）、发送命令到指定会话
- 菜单支持键盘上下选择、Enter 确认、Esc 关闭。

![主机右键菜单](../screenshots/context-tmux/01-host-context-menu.png)
![主机右键菜单中的 tmux 项](../screenshots/context-tmux/02-host-context-tmux.png)
![新建 tmux 会话对话框](../screenshots/context-tmux/04-tmux-new-session-dialog.png)
![tmux 会话列表](../screenshots/context-tmux/05-tmux-menu-with-sessions.png)
![tmux 分屏](../screenshots/context-tmux/06-tmux-split.png)
![tmux 新窗口](../screenshots/context-tmux/07-tmux-window.png)
![tmux 已分离](../screenshots/context-tmux/08-tmux-detached.png)
![未安装 tmux 的提示](../screenshots/context-tmux/10-tmux-not-installed.png)
![移动端右键菜单](../screenshots/context-tmux/11-mobile-context-menu.png)

## 8. 终端内使用快捷命令

- 在快捷命令面板点击「发送」会直接写入当前活动终端（见 [09 快捷命令](09-snippets-audit.md)）；也可从终端内「+」菜单快速新建快捷命令。
- 快捷命令发送后顶部出现 Toast 提示，终端收到对应命令。

![新建快捷命令对话框](../screenshots/go/C-12-snippet-create-dialog.png)
![发送快捷命令 Toast](../screenshots/go/C-13-snippet-sent-toast.png)
![终端收到快捷命令](../screenshots/go/C-14-terminal-received-snippet.png)

## 9. 终端广播

在标签栏打开「广播」开关后，在一个终端输入的命令会同步发送到所有已连接终端标签（多机同时执行）。

![终端广播](../screenshots/ux/10-broadcast.png)
