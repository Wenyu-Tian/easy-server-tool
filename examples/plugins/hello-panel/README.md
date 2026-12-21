# hello-panel — iframe 面板示例（方案 A）

纯前端插件：`ui/index.html` 被宿主通过 `<iframe sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads">` 加载到「Hello」面板中，地址为 `/api/plugins/hello-panel/assets/ui/index.html`。

演示的宿主桥接协议：

| 方向 | 消息 | 说明 |
| --- | --- | --- |
| 宿主 → iframe | `nebula:init` | `{ pluginId, theme: "dark", settings, hostWindow }` |
| 宿主 → iframe | `nebula:theme` | `{ theme: "dark" }` |
| iframe → 宿主 | `nebula:resize` | `{ height }` 调整 iframe 高度 |
| iframe → 宿主 | `nebula:notify` | `{ message, type }` 显示宿主 Toast |
| iframe → 宿主 | `nebula:copy` | `{ text }` 写入剪贴板 |
| iframe → 宿主 | `nebula:navigate` | `{ view }` 切换宿主视图 |

另外贡献了 1 条快捷命令、1 条终端菜单命令与 1 个软件中心工具 `tree`（apt，仅用于演示工具合并，不会在安装插件时执行）。

## 安装

界面：插件 → 安装插件 → 示例插件 → 安装「Hello 面板」；或上传 `dist/hello-panel.zip`；或 `POST /api/plugins/install {"sample":"hello-panel"}`。
