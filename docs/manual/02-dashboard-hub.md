# 02 仪表盘与功能大全

## 1. 仪表盘（默认首页）

登录后默认进入「仪表盘」视图（可在功能大全中点击顶部 tab 或 `Alt+2` 回到仪表盘）。

- **控制台宿主机指标**：CPU / 内存 / 磁盘 / 负载实时数值与 SVG 趋势图（3 秒轮询）。
- **主机在线统计**：在线 / 离线 / 未知数量与分组聚合。
- **主机健康列表**：展开某台主机可通过 SSH 拉取远端 `uptime` / `free -m` / `df -h /`。
- **最近会话**、**快捷入口**：一键跳转终端、文件、软件中心等。
- **数据备份卡片**（页面底部）：显示最近备份时间、立即备份按钮、进入恢复对话框。

![仪表盘（空主机引导）](../screenshots/go/A-01-empty-state.png)
![仪表盘（已有主机）](../screenshots/go/A-02-dashboard.png)
![数据备份卡片](../screenshots/stability/01-backup-card.png)
![从备份恢复确认](../screenshots/stability/02-restore-dialog.png)
![系统信息](../screenshots/stability/03-system-info.png)
![移动端仪表盘](../screenshots/stability/04-mobile.png)

## 2. 功能大全（Hub）

点击顶栏/标签栏「功能大全」（`Alt+1`），以桌面卡片网格展示全部功能，按分类分区：

| 分类 | 包含 |
| --- | --- |
| 核心 | 仪表盘、终端、文件管理、软件中心、系统设置 |
| 主机与终端 | 端口转发、批量执行、快捷命令、Nginx |
| Web 服务 | 建站向导、SSL 证书、访问统计、应用管理、计划任务、Docker |
| 数据与存储 | 网盘/对象存储、插件管理、数据库 |
| 监控与安全 | 会话记录、监控告警、**安全卫士** |
| 扩展 | **Bots** 等插件面板 |

每张卡片有独立的彩色标志图形、名称、一句话说明与「核心/插件」徽标。

![功能大全](../screenshots/hub/01-hub.png)

### 2.1 搜索与分类

- 顶部搜索框输入关键字（如 `docker`、`ssh`）即时过滤卡片；无结果时显示空状态。
- 分类 chips 可只看某个分类（如「Web 服务」）。

![分类筛选](../screenshots/hub/02-category-web.png)
![点击卡片跳转视图](../screenshots/hub/04-navigated.png)
![搜索](../screenshots/hub/03-search.png)
![搜索无结果](../screenshots/hub/03b-search-empty.png)

### 2.2 常用固定与自定义布局

- 卡片右下角星标（或在卡片上右键 → 固定）：加入顶部「常用」条，可拖拽排序。
- 「自定义布局」进入编辑模式：拖拽卡片调整顺序、点击眼睛隐藏/恢复、上移下移；更改立即保存到 `settings.ui.hub`，刷新/重启后保持。
- 「恢复默认」一键还原。

![自定义布局](../screenshots/hub/06-customize.png)
![刷新后保持自定义](../screenshots/hub/07-after-reload-custom.png)
![恢复默认](../screenshots/hub/08-reset.png)
![更多菜单导航](../screenshots/hub/04-navigated-more.png)

### 2.3 标签页与视图记忆

- 最近一次所在视图写入 `settings.ui.lastView`，刷新后回到该视图（如插件面板被禁用则回退仪表盘）。
- 插件面板内的子页签（如 Nginx 日志、Docker 镜像）也会记忆。
- 重新打开/刷新后，侧栏主机选中态与折叠状态保持。

![刷新后保持视图](../screenshots/hub/05-reload-keeps-view.png)
![侧栏状态保持](../screenshots/hub/09-sidebar-state.png)
![插件面板 Tab 保持](../screenshots/hub/tabs-02-nginx-logs-after-reload.png)
![Docker 面板子页签保持](../screenshots/hub/tabs-03-docker-images-after-reload.png)

### 2.4 移动端

窄屏下 Hub 卡片为 2 列网格，分类 chips 可横向滚动。

![移动端 Hub](../screenshots/hub/10-mobile-hub.png)

## 3. 全局命令面板

`Ctrl/⌘+K` 或点击顶栏搜索框打开：输入关键字搜索主机、页面、快捷命令；`↑/↓` 选择，`Enter` 执行，`Esc` 关闭。

![命令面板](../screenshots/go/C-15-command-palette-filter.png)
![命令面板搜索主机](../screenshots/go/C-16-command-palette-hosts.png)
![移动端命令面板](../screenshots/go/H-14-mobile-command-palette.png)
