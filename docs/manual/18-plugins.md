# 18 插件管理

「插件」视图（更多 → 插件）管理内置插件与外部扩展插件。

## 1. 插件列表

- **内置插件**（带「内置」徽标，不可卸载，可禁用/启用）：Nginx、建站向导、SSL 证书、访问统计、应用管理、计划任务、Docker、监控告警、数据库、**Bots**、**安全卫士** 等。
- **外部插件**：从示例或 zip 上传安装、从 URL 安装；卡片显示名称、版本、状态（运行中/已停止/启动中/错误）、权限声明、贡献项数量；操作：启用/禁用开关、重启、查看日志、卸载（需确认）。

![插件列表（内置）](../screenshots/plugins/01-plugins-empty-or-builtin.png)
![内置插件卡片](../screenshots/plugins/11-builtin-plugin-nginx.png)

## 2. 安装插件

点击「安装插件」打开对话框：

- **示例插件**页签：一键安装仓库内置的示例（数据插件、iframe 面板、sidecar 后端）。
- **上传 ZIP**：选择 `plugin.json` + 前端资源打包的 zip 安装。
- **从 URL 安装**：输入 zip 地址（出于 SSRF 防护，默认拒绝内网/本机地址，测试夹具可设 `NEBULA_PLUGIN_ALLOW_PRIVATE_URL=1`）。

![安装插件对话框](../screenshots/plugins/02-install-dialog.png)

## 3. 插件的贡献

- **数据/主题插件**：安装后出现在「终端外观设置」主题列表中（如 Neon Ocean）。
- **iframe 面板插件**：安装后主导航/更多菜单出现插件入口，面板在沙箱 iframe 中运行，通过 postMessage 与宿主通信（通知、导航）。
- **Sidecar 后端插件**：宿主为其分配本地端口并代理 `/api/plugins/<id>/api/*`；卡片显示运行端口与运行状态，可查看日志、重启、禁用。Sidecar 进程环境变量只保留白名单并剔除密钥类变量。

![已安装数据插件（主题）](../screenshots/plugins/03-installed-data-plugin.png)
![iframe 面板](../screenshots/plugins/04-iframe-panel.png)
![sidecar 运行中](../screenshots/plugins/05-sidecar-running.png)
![sidecar 面板](../screenshots/plugins/06-sidecar-panel.png)
![sidecar 日志](../screenshots/plugins/07-sidecar-logs.png)
![插件主题出现在外观设置](../screenshots/plugins/12-plugin-theme.png)

## 4. 禁用与卸载

- 关闭启用开关：插件状态变为已停止，其面板从导航与 Hub 消失，API 返回 409「插件未启用」；重新启用后恢复。
- 卸载外部插件：确认对话框后删除安装目录并从状态中移除（内置插件卸载按钮禁用并提示）。

![已禁用](../screenshots/plugins/08-disabled.png)
![卸载确认](../screenshots/plugins/09-uninstall-confirm.png)
![卸载后](../screenshots/plugins/10-after-uninstall.png)
![移动端插件列表](../screenshots/plugins/13-mobile-plugins.png)
![移动端安装对话框](../screenshots/plugins/14-mobile-install-dialog.png)

## 5. 开发自己的插件

插件清单 `plugin.json` 规范、权限声明、面板/工具/主题/命令/终端菜单贡献点、sidecar 与 iframe 协议见 [PLUGIN-SDK.md](../PLUGIN-SDK.md)。
